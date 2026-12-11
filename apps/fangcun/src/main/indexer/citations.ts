import type { DatabaseSync } from 'node:sqlite';

/**
 * 引用校验（spec fangcun-retrieval-context FR-9 / A-6）。
 *
 * 回答里每个 `path#Lx-Ly` 都回查索引：文件在不在、有没有块与该行区间**重叠**。
 * 不存在 → 标「引用待核」，**不删引用、不静默**（删了用户就无从判断是模型编的还是文件变了）。
 *
 * 为什么用「区间重叠」而不是「行号相等」：块的行区间是 [lineStart, lineEnd]，
 * 引用可能落在块中间；相等判定会把正常引用误报成幻觉。
 */

export interface CitationRef {
  locator: string;
  path: string;
  lineStart: number;
  lineEnd: number;
}

export interface CitationIssue extends CitationRef {
  reason: 'file-not-indexed' | 'no-chunk-in-range';
}

// 只认「以 / 开头的绝对路径」，避免把中文叙述粘进路径；路径里可以有空格（真实文件名常见）
const CITATION_RE = /(\/[^\n#]*?)#L(\d+)-L(\d+)/g;

/** 从回答文本里抽出所有 locator（容忍中文括号/引号包裹） */
export function extractCitations(text: string): CitationRef[] {
  const out: CitationRef[] = [];
  const seen = new Set<string>();
  CITATION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CITATION_RE.exec(text)) !== null) {
    const rawPath = m[1]
      .replace(/[`"'"'」』）)]+$/g, '')
      .replace(/[，,。；;：:]+$/g, '')
      .trim();
    if (rawPath.length === 0) continue;
    if (!rawPath.includes('/')) continue; // 只认绝对路径片段，避免把普通文字当路径
    const lineStart = Number(m[2]);
    const lineEnd = Number(m[3]);
    if (!Number.isFinite(lineStart) || !Number.isFinite(lineEnd)) continue;
    const locator = `${rawPath}#L${lineStart}-L${lineEnd}`;
    if (seen.has(locator)) continue;
    seen.add(locator);
    out.push({ locator, path: rawPath, lineStart, lineEnd });
  }
  return out;
}

/** 回查索引：返回「对不上」的引用 */
export function verifyCitations(
  text: string,
  db: DatabaseSync,
): { total: number; issues: CitationIssue[]; ok: CitationRef[] } {
  const refs = extractCitations(text);
  if (refs.length === 0) return { total: 0, issues: [], ok: [] };
  const issues: CitationIssue[] = [];
  const ok: CitationRef[] = [];
  for (const ref of refs) {
    const file = db.prepare('SELECT id FROM files WHERE path = ?').get(ref.path) as { id: number } | undefined;
    if (!file) {
      issues.push({ ...ref, reason: 'file-not-indexed' });
      continue;
    }
    const overlap = db
      .prepare(
        `SELECT c.id FROM chunks c
         WHERE c.file_id = ? AND NOT (c.line_end < ? OR c.line_start > ?)
         LIMIT 1`,
      )
      .get(Number(file.id), ref.lineStart, ref.lineEnd) as { id: number } | undefined;
    if (!overlap) issues.push({ ...ref, reason: 'no-chunk-in-range' });
    else ok.push(ref);
  }
  return { total: refs.length, issues, ok };
}

/** 给 UI / 模型看的一句话（不静默、不删引用） */
export function citationNote(result: { total: number; issues: CitationIssue[] }): string {
  if (result.total === 0) return '';
  if (result.issues.length === 0) return `引用核对：${result.total} 处均可回查`;
  const first = result.issues[0];
  return `引用待核：${result.issues.length}/${result.total} 处回查不到（如 ${first.locator}，${
    first.reason === 'file-not-indexed' ? '文件不在索引里' : '该行区间没有索引块'
  }）`;
}
