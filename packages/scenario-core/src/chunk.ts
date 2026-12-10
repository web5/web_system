// 分块（纯 TS）—— 检索精度的地基。
//
// 口径来自 05 §4.2：单块 ≤800 tokens（中文≈1.5 字/token，故这里用字符预算 1200）、重叠 120；
// 每块必须带 file_id + char_start/char_end（引用能定位的前提），本文件额外给出 line_start/line_end
// 与标题路径（md 场景下「哪一节」比「第几页」更有用）。
//
// 🔴 块 text 一律是原文的精确切片 `source.slice(charStart, charEnd)`：
//    引用坐标要和真实文件对得上，所以宁可把中间的标题行、空行一起带进块里，也不重新拼字符串。

export type ChunkKind = 'heading' | 'text' | 'row'

export interface TextChunk {
  kind: ChunkKind
  /** 文件内从 0 开始的块序号 */
  ordinal: number
  /** Markdown 标题路径，如 `年报 / 3 财务摘要`；纯文本为空串 */
  headingPath: string
  /** 1-based 行号（含） */
  lineStart: number
  lineEnd: number
  /** 0-based 字符区间 [charStart, charEnd) */
  charStart: number
  charEnd: number
  text: string
}

export interface ChunkOptions {
  /** 单块字符上限（默认 1200 ≈ 800 tokens） */
  maxChars?: number
  /** 相邻块重叠字符（默认 120，只在超长块硬切时生效） */
  overlapChars?: number
  /** markdown = 认标题层级；rows = 按行切且行不跨块合并（csv/tsv）；plain = 只按空行分段 */
  profile?: 'markdown' | 'plain' | 'rows'
}

const DEFAULT_MAX_CHARS = 1200
const DEFAULT_OVERLAP = 120

interface Block {
  kind: ChunkKind
  headingPath: string
  lineStart: number
  lineEnd: number
  charStart: number
  charEnd: number
  text: string
}

const HEADING_RE = /^(#{1,6})\s+(.*\S)\s*$/;

interface Line {
  text: string
  start: number
}

/** 按行扫一遍，切成「段落块」；标题只更新标题路径，不单独成块（否则每节开头都是碎块） */
function blockize(text: string, profile: NonNullable<ChunkOptions['profile']>): Block[] {
  const blocks: Block[] = [];
  if (text.length === 0) return blocks;

  const lines: Line[] = [];
  let cursor = 0;
  for (const rawLine of text.split('\n')) {
    lines.push({ text: rawLine, start: cursor });
    cursor += rawLine.length + 1; // +1 是被 split 吃掉的那个 \n
  }

  const headings: string[] = [];
  const headingPath = (): string => headings.filter((h) => h.length > 0).join(' / ');
  let pending: Block | null = null;

  const flush = (): void => {
    if (!pending) return;
    const trimmed = pending.text.replace(/\s+$/, '');
    if (trimmed.length === 0) {
      pending = null;
      return;
    }
    pending.text = trimmed;
    pending.charEnd = pending.charStart + trimmed.length;
    blocks.push(pending);
    pending = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    if (profile === 'markdown') {
      const m = HEADING_RE.exec(line.text);
      if (m) {
        flush();
        const level = m[1].length;
        headings.length = Math.min(headings.length, level);
        headings[level - 1] = m[2];
        continue; // 标题文本通过 headingPath 注入 FTS，不单独占块
      }
    }

    if (line.text.trim().length === 0) {
      flush();
      continue;
    }

    if (profile === 'rows') {
      // 表格行：一行一块（行不跨块合并，避免「张冠李戴」）；合并成 ≤maxChars 的块由 pack 负责
      blocks.push({
        kind: 'row',
        headingPath: headingPath(),
        lineStart: lineNo,
        lineEnd: lineNo,
        charStart: line.start,
        charEnd: line.start + line.text.length,
        text: line.text,
      });
      continue;
    }

    if (!pending) {
      pending = {
        kind: 'text',
        headingPath: headingPath(),
        lineStart: lineNo,
        lineEnd: lineNo,
        charStart: line.start,
        charEnd: line.start + line.text.length,
        text: line.text,
      };
    } else {
      pending.text += '\n' + line.text;
      pending.lineEnd = lineNo;
      pending.charEnd = line.start + line.text.length;
    }
  }
  flush();
  return blocks;
}

/** 单块超长：按字符硬切，保留 overlap，保证坐标连续可回读 */
function splitLongBlock(block: Block, maxChars: number, overlap: number): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const step = Math.max(1, maxChars - overlap);
  for (let start = 0; start < block.text.length; start += step) {
    const end = Math.min(start + maxChars, block.text.length);
    ranges.push({ start, end });
    if (end >= block.text.length) break;
  }
  return ranges;
}

function pack(blocks: Block[], source: string, maxChars: number, overlap: number): TextChunk[] {
  const chunks: TextChunk[] = [];
  let group: Block[] = [];
  let groupChars = 0;

  const emit = (): void => {
    if (group.length === 0) return;
    const first = group[0];
    const last = group[group.length - 1];
    const charStart = first.charStart;
    const charEnd = Math.min(last.charEnd, source.length);
    chunks.push({
      kind: group.some((b) => b.kind === 'row') ? 'row' : 'text',
      ordinal: chunks.length,
      headingPath: first.headingPath,
      lineStart: first.lineStart,
      lineEnd: last.lineEnd,
      charStart,
      charEnd,
      text: source.slice(charStart, charEnd),
    });
    group = [];
    groupChars = 0;
  };

  for (const block of blocks) {
    if (block.text.length > maxChars) {
      for (const range of splitLongBlock(block, maxChars, overlap)) {
        emit();
        const charStart = block.charStart + range.start;
        const charEnd = block.charStart + range.end;
        chunks.push({
          kind: block.kind,
          ordinal: chunks.length,
          headingPath: block.headingPath,
          lineStart: block.lineStart,
          lineEnd: block.lineEnd,
          charStart,
          charEnd,
          text: source.slice(charStart, charEnd),
        });
      }
      continue;
    }
    if (groupChars > 0 && groupChars + block.text.length + 1 > maxChars) emit();
    // 标题路径变了就断开：一个块只能声明一节，否则引用会指错章节
    const head = group[0];
    if (head && head.headingPath !== block.headingPath) emit();
    group.push(block);
    groupChars += block.text.length + 1;
  }
  emit();
  return chunks;
}

/**
 * 主入口：文本 → 块。
 * 空文本返回 []（空文件不该产生 0 长度块，否则检索会返回一堆空摘要）。
 */
export function chunkText(text: string, opts: ChunkOptions = {}): TextChunk[] {
  const maxChars = Math.max(80, opts.maxChars ?? DEFAULT_MAX_CHARS);
  const overlap = Math.max(0, Math.min(opts.overlapChars ?? DEFAULT_OVERLAP, Math.floor(maxChars / 2)));
  const profile = opts.profile ?? 'plain';
  if (text.trim().length === 0) return [];
  return pack(blockize(text, profile), text, maxChars, overlap);
}

/** 按扩展名挑分块档位：csv/tsv 按行，md 认标题，其余按段落 */
export function profileForExt(ext: string): NonNullable<ChunkOptions['profile']> {
  const e = ext.toLowerCase().replace(/^\./, '');
  if (e === 'csv' || e === 'tsv') return 'rows';
  if (e === 'md' || e === 'markdown' || e === 'mdx') return 'markdown';
  return 'plain';
}
