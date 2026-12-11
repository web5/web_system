import { extractDocx } from './docx';
import { extractXlsx } from './xlsx';
import { ZipError } from './zip';

/**
 * office 抽取分发（spec fangcun-space-index FR-10~FR-13）。
 *
 * 输出**片段**而不是一整段文本：xlsx 要按 sheet 分段（每段 heading_path = sheet 名），
 * pdf 以后按页分段；docx 只需一段（标题由 chunkText 的 markdown profile 还原）。
 * 坐标口径：docx 行号 = 段序号；xlsx 行号 = 真实行号；pdf 行号 = 页内行序 + page 字段。
 */

export type ExtractKind = 'paragraph' | 'row' | 'page';

export interface ExtractSegment {
  /** 供 chunkText 的文本（一行 = 一个段/行/页内行） */
  text: string;
  profile: 'markdown' | 'plain' | 'rows';
  kind: ExtractKind;
  /** 非空时覆盖 chunk 的 heading_path（xlsx 用 sheet 名） */
  headingPath: string;
  /** 段数 / 行数 / 页数（写进 detail，便于用户判断"抽到多少"） */
  units: number;
}

export interface ExtractOutcome {
  segments: ExtractSegment[];
  /** 人话说明（写进 files.detail / 日志） */
  note: string;
}

export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractError';
  }
}

/** M1 能抽正文的格式（其余走 unsupported + 原因） */
export const EXTRACTABLE_EXTS = new Set(['docx', 'xlsx']);

export function isExtractable(ext: string): boolean {
  return EXTRACTABLE_EXTS.has(ext.toLowerCase());
}

export function extractDocument(ext: string, buf: Buffer): ExtractOutcome {
  const e = ext.toLowerCase();
  try {
    if (e === 'docx') {
      const out = extractDocx(buf);
      return {
        segments: [{ text: out.text, profile: 'markdown', kind: 'paragraph', headingPath: '', units: out.paragraphs }],
        note: `docx · ${out.paragraphs} 段 · ${out.headings} 个标题`,
      };
    }
    if (e === 'xlsx') {
      const out = extractXlsx(buf);
      const segments: ExtractSegment[] = out.sheets.map((s) => ({
        text: s.text,
        profile: 'rows',
        kind: 'row',
        headingPath: s.name,
        units: s.rows,
      }));
      const rows = out.sheets.reduce((n, s) => n + s.rows, 0);
      return { segments, note: `xlsx · ${out.sheets.length} 表 · ${rows} 行` };
    }
    if (e === 'pdf') {
      throw new ExtractError('PDF 正文抽取尚未接入（M1 下一片）；当前只记元数据');
    }
    throw new ExtractError(`不支持的格式：${e}`);
  } catch (err) {
    if (err instanceof ExtractError) throw err;
    if (err instanceof ZipError) throw new ExtractError(err.message);
    throw new ExtractError(`抽取失败：${(err as Error).message}`);
  }
}
