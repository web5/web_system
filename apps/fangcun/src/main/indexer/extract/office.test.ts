import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { chunkText } from '@fangcun/core';
import { extractDocx } from './docx';
import { extractXlsx } from './xlsx';
import { ExtractError, extractDocument, isExtractable } from './index';
import { openZip, ZipError } from './zip';

/**
 * office 抽取（spec fangcun-space-index FR-10~FR-13）。
 * 夹具是真文件（python-docx / openpyxl 生成），不是手搓 XML —— 手搓的 XML 测不出真实 zip 结构。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(here, '..', '__fixtures__');
const docxBuf = readFileSync(path.join(FIX, 'sample.docx'));
const xlsxBuf = readFileSync(path.join(FIX, 'sample.xlsx'));
const pdfEnBuf = readFileSync(path.join(FIX, 'sample-en.pdf'));
const pdfZhBuf = readFileSync(path.join(FIX, 'sample-zh.pdf'));

describe('ZIP 读取', () => {
  it('能打开真 docx 并列出条目', () => {
    const zip = openZip(docxBuf);
    expect(zip.has('word/document.xml')).toBe(true);
    expect(zip.names().length).toBeGreaterThan(3);
  });

  it('非 zip 数据抛 ZipError（原因可给人看）', () => {
    expect(() => openZip(Buffer.from('这不是 zip'))).toThrow(ZipError);
  });

  it('解压炸弹上限：单条目超限抛错', () => {
    const zip = openZip(docxBuf, { maxEntryBytes: 10 });
    expect(() => zip.read('word/document.xml')).toThrow(ZipError);
  });
});

describe('docx 抽取', () => {
  it('标题转 Markdown、正文可读、段数/标题数有统计', () => {
    const out = extractDocx(docxBuf);
    expect(out.text).toContain('净息差 1.83%');
    expect(out.text).toContain('拨备覆盖率 261%');
    expect(out.text.split('\n')[0]).toMatch(/^#\s+平安银行/);
    expect(out.headings).toBeGreaterThanOrEqual(3);
    expect(out.paragraphs).toBeGreaterThanOrEqual(5);
  });

  it('切块后 heading_path 能定位到「财务摘要」一节', () => {
    const out = extractDocx(docxBuf);
    const chunks = chunkText(out.text, { profile: 'markdown' });
    const hit = chunks.find((c) => c.text.includes('净息差'));
    expect(hit).toBeTruthy();
    expect(hit?.headingPath).toContain('财务摘要');
    expect(hit?.lineStart).toBeGreaterThan(0);
  });
});

describe('xlsx 抽取', () => {
  it('按 sheet 分段、表名保留、行号为真实行号', () => {
    const out = extractXlsx(xlsxBuf);
    const names = out.sheets.map((s) => s.name);
    expect(names).toEqual(['财务摘要', '风险']);
    const main = out.sheets[0];
    // 第 1 行表头、第 2 行手续费收入
    expect(main.text.split('\n')[0]).toContain('科目');
    expect(main.text.split('\n')[1]).toContain('手续费收入');
    expect(main.text.split('\n')[1]).toContain('12.4');
    expect(main.rows).toBe(3);
  });

  it('chunkText 的 rows profile：块覆盖的真实行区间可回读（小表会合并成一块）', () => {
    const out = extractXlsx(xlsxBuf);
    const chunks = chunkText(out.sheets[0].text, { profile: 'rows' });
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    const first = chunks[0];
    // 表头在第 1 行、手续费收入在第 2 行 → 块的行区间必须覆盖到 2
    expect(first.lineStart).toBe(1);
    expect(first.lineEnd).toBeGreaterThanOrEqual(2);
    expect(first.text).toContain('科目');
    expect(first.text).toContain('手续费收入');
    expect(chunks.every((c) => c.kind === 'row')).toBe(true);
  });
});

describe('pdf 抽取（真 cupsfilter 生成）', () => {
  it('英文 pdf：能抽到文本层，页码从 1 开始', () => {
    const out = extractDocument('pdf', pdfEnBuf);
    expect(out.segments.length).toBeGreaterThanOrEqual(1);
    expect(out.segments[0].page).toBe(1);
    expect(out.segments[0].kind).toBe('page');
    expect(out.segments.map((x) => x.text).join('\n')).toMatch(/interest margin/i);
    expect(out.note).toMatch(/pdf · \d+ 页/);
  });

  it('中文 pdf：走 ToUnicode 映射，中文可读', () => {
    const out = extractDocument('pdf', pdfZhBuf);
    const text = out.segments.map((x) => x.text).join('\n');
    expect(text).toContain('净息差');
    expect(out.note).toContain('中文映射');
    // 页内行号从 1 开始（每页独立切块）
    const chunks = chunkText(out.segments[0].text, { profile: 'plain' });
    expect(chunks[0].lineStart).toBe(1);
  });

  it('扫描件（无文本层）与加密 pdf 明确报原因', () => {
    const empty = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer <<>>\n%%EOF\n', 'latin1');
    expect(() => extractDocument('pdf', empty)).toThrow(ExtractError);
    const encrypted = Buffer.from('%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n%%EOF\n', 'latin1');
    expect(() => extractDocument('pdf', encrypted)).toThrow(/加密/);
  });
});

describe('分发与失败口径', () => {
  it('docx/xlsx 可抽取，pdf 明确报"未接入"，其它格式不支持', () => {
    expect(isExtractable('docx')).toBe(true);
    expect(isExtractable('xlsx')).toBe(true);
    expect(isExtractable('pdf')).toBe(true);
    expect(() => extractDocument('pdf', Buffer.from('x'))).toThrow(ExtractError);
    expect(() => extractDocument('doc', Buffer.from('x'))).toThrow(ExtractError);
    expect(() => extractDocument('ppt', Buffer.from('x'))).toThrow(ExtractError);
  });

  it('坏文件给出人话原因，而不是抛原始异常', () => {
    try {
      extractDocument('docx', Buffer.from('not-a-zip'));
      throw new Error('应当抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(ExtractError);
      expect((err as Error).message.length).toBeGreaterThan(0);
    }
  });

  it('抽取结果带 note（段数/行数），供 files.detail 展示', () => {
    expect(extractDocument('docx', docxBuf).note).toMatch(/docx · \d+ 段/);
    expect(extractDocument('xlsx', xlsxBuf).note).toMatch(/xlsx · 2 表/);
  });
});
