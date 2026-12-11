import { openZip, ZipError } from './zip';

/**
 * docx 正文抽取（spec fangcun-space-index FR-10/FR-13）。
 *
 * 口径：
 *   - 一个 `<w:p>` = 一行；**行号 = 段序号**（docx 没有物理行，这是唯一可回读的坐标）；
 *   - 标题样式（Heading1/标题 1/Title）转成 Markdown `#`，让 chunkText 的 markdown profile
 *     自动算出 heading_path —— 引用能说「哪一节」，而不是「第几段」；
 *   - 抽不出正文（无 word/document.xml / 加密 / 超限）抛 `ZipError`，原因要能直接给用户看。
 */

const MAX_XML_BYTES = 32 * 1024 * 1024;

export interface DocxExtract {
  /** 一行一个段落；标题是 `#` 前缀的 Markdown 行 */
  text: string;
  paragraphs: number;
  headings: number;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

/** 段落内可见文本：w:t 拼接，w:tab → \t，w:br → 空格 */
function paragraphText(xml: string): string {
  let out = '';
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (m[1] !== undefined) out += decodeEntities(m[1]);
    else if (m[0].startsWith('<w:tab')) out += '\t';
    else out += ' ';
  }
  return out.replace(/\s+$/g, '');
}

function headingLevel(xml: string): number {
  const style = /<w:pStyle[^>]*w:val="([^"]+)"/.exec(xml)?.[1] ?? '';
  const numbered = /(?:heading|标题)\s*([1-6])/i.exec(style);
  if (numbered) return Number(numbered[1]);
  if (/^(title|标题)$/i.test(style)) return 1;
  return 0;
}

export function extractDocx(buf: Buffer): DocxExtract {
  let zip;
  try {
    zip = openZip(buf);
  } catch (err) {
    throw err instanceof ZipError ? err : new ZipError('docx 解包失败');
  }
  if (!zip.has('word/document.xml')) throw new ZipError('docx 缺少 word/document.xml（可能是旧版 .doc 改名）');
  if (zip.sizeOf('word/document.xml') > MAX_XML_BYTES) throw new ZipError('docx 正文过大（>32MB）');
  const xml = zip.text('word/document.xml');
  if (!xml || xml.length === 0) throw new ZipError('docx 正文为空');

  const lines: string[] = [];
  let headings = 0;
  const re = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const inner = m[1] ?? '';
    const text = paragraphText(inner);
    const level = headingLevel(inner);
    if (level > 0 && text.trim().length > 0) {
      headings += 1;
      lines.push(`${'#'.repeat(Math.min(level, 6))} ${text.trim()}`);
    } else {
      lines.push(text);
    }
  }
  if (lines.length === 0) throw new ZipError('docx 里没有可抽取的段落');
  return { text: lines.join('\n'), paragraphs: lines.length, headings };
}
