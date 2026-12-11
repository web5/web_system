import { openZip, ZipError } from './zip';

/**
 * xlsx 正文抽取（spec fangcun-space-index FR-11/FR-13）。
 *
 * 口径：
 *   - 一个 sheet 一个片段，`headingPath` = sheet 名（引用能说「财务摘要 表」）；
 *   - **行号 = 真实 Excel 行号**：空行补成空串，保证 `lineStart` 能直接回读第 N 行；
 *   - 单元格按列字母排序、空列用空串占位，`\t` 分隔（照抄表格结构，便于搜索与阅读）；
 *   - 超过上限（行/单元格）抛 `ZipError`，原因给用户看。
 */

const MAX_ROWS_PER_SHEET = 20_000;
const MAX_CELLS = 500_000;

export interface XlsxSheet {
  name: string;
  /** 一行一个 Excel 行；行号 = 1..maxRow */
  text: string;
  rows: number;
}

export interface XlsxExtract {
  sheets: XlsxSheet[];
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

function textOf(xml: string): string {
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out += decodeXml(m[1]);
  return out;
}

function colIndex(ref: string): number {
  const letters = /^[A-Za-z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const re = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(textOf(m[1]));
  return out;
}

interface SheetRef {
  name: string;
  target: string;
}

function parseWorkbook(zip: ReturnType<typeof openZip>): SheetRef[] {
  const wb = zip.text('xl/workbook.xml');
  const relsXml = zip.text('xl/_rels/workbook.xml.rels');
  if (!wb) throw new ZipError('xlsx 缺少 xl/workbook.xml');
  const rels = new Map<string, string>();
  if (relsXml) {
    const rre = /<Relationship\b([^>]*)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rre.exec(relsXml)) !== null) {
      const attrs = rm[1];
      const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
      const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
      if (id && target) rels.set(id, target);
    }
  }
  const out: SheetRef[] = [];
  const re = /<sheet\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wb)) !== null) {
    const attrs = m[1];
    const name = decodeXml(/\bname="([^"]*)"/.exec(attrs)?.[1] ?? '');
    const rid = /\br:id="([^"]+)"/.exec(attrs)?.[1] ?? '';
    const target = rels.get(rid) ?? '';
    if (!name || !target) continue;
    const normalized = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    out.push({ name, target: normalized.replace(/\/\.\//g, '/') });
  }
  return out;
}

function parseSheet(xml: string, shared: string[], sheetName: string): XlsxSheet {
  const rows = new Map<number, string>();
  let maxRow = 0;
  let cellCount = 0;
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(xml)) !== null) {
    const attrs = rm[1] ?? '';
    const inner = rm[2] ?? '';
    const rowNo = Number(/\br="(\d+)"/.exec(attrs)?.[1] ?? 0);
    if (!Number.isFinite(rowNo) || rowNo <= 0) continue;
    if (rowNo > MAX_ROWS_PER_SHEET) throw new ZipError(`表「${sheetName}」行数过多（>${MAX_ROWS_PER_SHEET}）`);

    const cells: Array<{ col: number; value: string }> = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(inner)) !== null) {
      const cattrs = cm[1] ?? '';
      const body = cm[2] ?? '';
      const ref = /\br="([A-Za-z]+\d+)"/.exec(cattrs)?.[1] ?? '';
      const type = /\bt="([^"]+)"/.exec(cattrs)?.[1] ?? 'n';
      const col = colIndex(ref);
      if (col < 0) continue;
      cellCount += 1;
      if (cellCount > MAX_CELLS) throw new ZipError('xlsx 单元格过多（>50 万）');
      let value = '';
      if (type === 's') {
        const idx = Number(textOf(body));
        value = Number.isFinite(idx) ? (shared[idx] ?? '') : '';
      } else if (type === 'inlineStr') {
        value = textOf(body);
      } else if (type === 'str' || type === 'n' || type === 'b') {
        value = decodeXml(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      } else {
        // 公式错误/日期序列号等：取原值即可，不猜语义
        value = decodeXml(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      }
      cells.push({ col, value: value.replace(/[\t\r\n]+/g, ' ').trim() });
    }
    if (cells.length === 0) continue;
    const width = Math.max(...cells.map((c) => c.col)) + 1;
    const line = Array.from({ length: width }, () => '').map(() => '');
    for (const c of cells) line[c.col] = c.value;
    rows.set(rowNo, line.join('\t'));
    if (rowNo > maxRow) maxRow = rowNo;
  }

  const lines: string[] = [];
  for (let r = 1; r <= maxRow; r += 1) lines.push(rows.get(r) ?? '');
  return { name: sheetName, text: lines.join('\n'), rows: maxRow };
}

export function extractXlsx(buf: Buffer): XlsxExtract {
  let zip;
  try {
    zip = openZip(buf);
  } catch (err) {
    throw err instanceof ZipError ? err : new ZipError('xlsx 解包失败');
  }
  const refs = parseWorkbook(zip);
  if (refs.length === 0) throw new ZipError('xlsx 里没有工作表');
  const sharedXml = zip.text('xl/sharedStrings.xml');
  const shared = sharedXml ? parseSharedStrings(sharedXml) : [];

  const sheets: XlsxSheet[] = [];
  for (const ref of refs) {
    const xml = zip.text(ref.target);
    if (!xml) continue;
    const sheet = parseSheet(xml, shared, ref.name);
    // 全空表（只有空行）不产出片段，避免索引里出现一堆空块
    if (sheet.text.trim().length === 0) continue;
    sheets.push(sheet);
  }
  if (sheets.length === 0) throw new ZipError('xlsx 所有工作表都是空的');
  return { sheets };
}
