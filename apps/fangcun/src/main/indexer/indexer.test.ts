import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openIndexDb } from './db';
import { scanAndIndex } from './scan';
import { searchIndex } from './search';

/**
 * 索引链路集成测试：真文件系统（tmpdir）+ 真 SQLite（node:sqlite，:memory:）。
 * 钉住四件事：中文 2 字词能命中、引用坐标能回读原文、增量只处理变化的文件、删文件后索引对账。
 */

let root: string;
let db: DatabaseSync;

const md = [
  '# 平安银行 2024 年报',
  '',
  '## 3 财务摘要',
  '',
  '净息差 1.83%，同比下降 12bp。手续费收入 12.4 亿元。',
  '',
  '## 4 风险提示',
  '',
  '不良率 1.12%，拨备覆盖率 261%。',
].join('\n');

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'scenario-index-'));
  await writeFile(path.join(root, 'bank.md'), md, 'utf-8');
  await writeFile(path.join(root, 'maoli.csv'), '科目,金额\n毛利,1200\n净利,800\n', 'utf-8');
  await writeFile(path.join(root, 'notes.txt'), 'ROE 12.3%\n这是纯文本笔记，讲估值。\n', 'utf-8');
  await writeFile(path.join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  // 隐藏目录与 node_modules 必须被跳过
  await mkdir(path.join(root, '.hidden'), { recursive: true });
  await writeFile(path.join(root, '.hidden', 'secret.md'), '# 不该被索引\n净息差\n', 'utf-8');
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(path.join(root, 'node_modules', 'pkg', 'readme.md'), '# 依赖不该被索引\n', 'utf-8');
  // .env 命中敏感清单
  await writeFile(path.join(root, '.env'), 'TOKEN=secret\n', 'utf-8');
  // office：真夹具（python-docx / openpyxl 生成）
  const fixDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__');
  await copyFile(path.join(fixDir, 'sample.docx'), path.join(root, 'research-note.docx'));
  await copyFile(path.join(fixDir, 'sample.xlsx'), path.join(root, 'financials.xlsx'));
  // 真中文 pdf（cupsfilter 生成，带 ToUnicode）
  await copyFile(path.join(fixDir, 'sample-zh.pdf'), path.join(root, 'research.pdf'));
  // 加密 pdf：必须记 unsupported + 原因（不假装索引成功）
  await writeFile(
    path.join(root, 'locked.pdf'),
    Buffer.from('%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n%%EOF\n', 'latin1'),
  );

  db = openIndexDb(':memory:');
});

afterAll(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('扫描 + 建索引', () => {

  it('只索引文本文件，二进制记 binary，隐藏/依赖目录与敏感文件跳过', async () => {
    const res = await scanAndIndex({ db, root });
    // 3 个文本 + 3 个可抽取（docx/xlsx/pdf）；.bin 记 binary、加密 pdf 记 unsupported
    expect(res.indexed).toBe(6);
    expect(res.failed).toBe(0);
    expect(res.chunks).toBeGreaterThanOrEqual(3);

    const paths = (db.prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map((r) =>
      String(r.path),
    );
    expect(paths.some((p) => p.endsWith('bank.md'))).toBe(true);
    expect(paths.some((p) => p.includes('.hidden'))).toBe(false);
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(paths.some((p) => p.endsWith('.env'))).toBe(false);
  });

  it('块的 text 必须是原文精确切片（引用能回读）', () => {
    const rows = db.prepare("SELECT text, char_start, char_end, path FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.path LIKE '%bank.md'").all() as Array<{
      text: string;
      char_start: number;
      char_end: number;
    }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(md.slice(Number(r.char_start), Number(r.char_end))).toBe(String(r.text));
    }
  });
});

describe('检索', () => {
  it('中文 2 字词命中（bigram 索引的核心目的）', () => {
    const res = searchIndex({ db, query: '息差' });
    expect(res.hits.length).toBeGreaterThan(0);
    // 现在 docx 也含「净息差」：按文件筛，不赌排名第一
    const hit = res.hits.find((h) => h.path.endsWith('bank.md'));
    expect(hit).toBeTruthy();
    if (!hit) throw new Error('bank.md 未被检索到');
    expect(hit.snippet).toContain('净息差');
    expect(hit.matched).toContain('息差');
    expect(hit.why).toContain('命中');
  });

  it('引用坐标可定位到行区间，locator 直接可用', () => {
    const hit = searchIndex({ db, query: '净息差' }).hits.find((h) => h.path.endsWith('bank.md'));
    expect(hit).toBeTruthy();
    if (!hit) throw new Error('bank.md 未被检索到');
    expect(hit.citation.lineStart).toBeGreaterThan(0);
    expect(hit.citation.lineEnd).toBeGreaterThanOrEqual(hit.citation.lineStart);
    expect(hit.citation.locator).toBe(`${hit.path}#L${hit.citation.lineStart}-L${hit.citation.lineEnd}`);
    const line = md.split('\n')[hit.citation.lineStart - 1];
    expect(line).toContain('净息差');
  });

  it('标题路径参与检索：问「风险提示」命中该节正文', () => {
    const res = searchIndex({ db, query: '风险提示' });
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].headingPath).toContain('风险提示');
    expect(res.hits[0].snippet).toContain('不良率');
  });

  it('拉丁词大小写不敏感', () => {
    expect(searchIndex({ db, query: 'roe' }).hits.length).toBeGreaterThan(0);
  });

  it('单字 CJK 用 LIKE 兜底且带说明', () => {
    const res = searchIndex({ db, query: '贷' });
    expect(res.note ?? '').toBeTruthy();
  });

  it('无命中时给得出原因，不是空数组了事', () => {
    const res = searchIndex({ db, query: '量子退火算法' });
    expect(res.hits).toEqual([]);
    expect(String(res.note)).toContain('没有命中');
  });

  it('同一文件最多 3 块（避免单文件霸榜）', () => {
    const res = searchIndex({ db, query: '净息差 手续费 不良率 拨备 毛利 净利', limit: 10 });
    const perFile = new Map<string, number>();
    for (const h of res.hits) perFile.set(h.path, (perFile.get(h.path) ?? 0) + 1);
    for (const n of perFile.values()) expect(n).toBeLessThanOrEqual(3);
  });
});

describe('增量与对账', () => {
  it('内容没变就不重切块（第二次扫描全 skip）', async () => {
    const res = await scanAndIndex({ db, root });
    expect(res.skipped).toBe(6);
    expect(res.chunks).toBe(0);
  });

  it('内容变了只重索引那一个文件', async () => {
    const file = path.join(root, 'notes.txt');
    await writeFile(file, 'ROE 15.1%\n新内容：估值切换。\n', 'utf-8');
    const res = await scanAndIndex({ db, root });
    expect(res.indexed).toBe(1);
    expect(res.skipped).toBe(5);
    expect(searchIndex({ db, query: '估值切换' }).hits.length).toBeGreaterThan(0);
  });

  it('文件被删掉后索引对账移除，检索不再返回', async () => {
    await rm(path.join(root, 'maoli.csv'));
    const res = await scanAndIndex({ db, root });
    expect(res.missingRemoved).toBe(1);
    expect(searchIndex({ db, query: '毛利' }).hits.every((h) => !h.path.endsWith('maoli.csv'))).toBe(true);
  });
});

describe('office 抽取落地（真夹具）', () => {
  it('docx/xlsx 抽正文可检索；pdf 记 unsupported 并写明原因', () => {
    const docxRows = db
      .prepare("SELECT path, text_status, detail FROM files WHERE path LIKE '%research-note.docx'")
      .all() as Array<{ path: string; text_status: string; detail: string }>;
    expect(docxRows[0]?.text_status).toBe('indexed');
    expect(docxRows[0]?.detail).toMatch(/docx · \d+ 段/);

    const xlsxRows = db
      .prepare("SELECT path, text_status, detail FROM files WHERE path LIKE '%financials.xlsx'")
      .all() as Array<{ path: string; text_status: string; detail: string }>;
    expect(xlsxRows[0]?.text_status).toBe('indexed');
    expect(xlsxRows[0]?.detail).toMatch(/xlsx · 2 表/);

    const pdfRows = db
      .prepare("SELECT path, text_status, detail FROM files WHERE path LIKE '%research.pdf'")
      .all() as Array<{ path: string; text_status: string; detail: string }>;
    expect(pdfRows[0]?.text_status).toBe('indexed');
    expect(pdfRows[0]?.detail).toMatch(/pdf · \d+ 页/);

    const lockedRows = db
      .prepare("SELECT path, text_status, detail FROM files WHERE path LIKE '%locked.pdf'")
      .all() as Array<{ path: string; text_status: string; detail: string }>;
    expect(lockedRows[0]?.text_status).toBe('unsupported');
    expect(lockedRows[0]?.detail).toMatch(/加密/);

    // pdf 的 chunk 带页码，且中文正文可命中
    const pdfHit = searchIndex({ db, query: '净息差', limit: 8 }).hits.find((h) => h.path.endsWith('research.pdf'));
    expect(pdfHit).toBeTruthy();
    const pdfChunk = db.prepare('SELECT page FROM chunks WHERE id = ?').get(Number(pdfHit?.chunkId)) as {
      page: number | null;
    };
    expect(Number(pdfChunk.page)).toBe(1);

    // 正文命中 + 章节定位（docx 的 heading_path 来自标题样式）
    const hit = searchIndex({ db, query: '净息差', limit: 5 }).hits.find((h) => h.path.endsWith('research-note.docx'));
    expect(hit).toBeTruthy();
    expect(hit?.headingPath).toContain('财务摘要');
    // xlsx 的 heading_path 是 sheet 名
    const rowHit = searchIndex({ db, query: '手续费收入', limit: 5 }).hits.find((h) => h.path.endsWith('financials.xlsx'));
    expect(rowHit).toBeTruthy();
    expect(rowHit?.headingPath).toContain('财务摘要');
  });
});
