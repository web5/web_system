import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { tokensForIndex } from '@fangcun/core';
import {
  insertChunks,
  openIndexDb,
  upsertFile,
  upsertWorkspace,
} from './db';
import { buildSpatialMap } from './map';
import { searchIndex } from './search';

/**
 * 检索上下文（spec fangcun-retrieval-context FR-1/FR-4/FR-6/FR-7）。
 * 钉住：L0 地图的预算与空态、verdict 三态、find_doc 文件名优先、types/since 过滤。
 */

function addFile(
  db: DatabaseSync,
  workspaceId: number,
  filePath: string,
  text: string,
  opts: { mtime?: number; ext?: string } = {},
): number {
  const mtime = opts.mtime ?? Date.now();
  const id = upsertFile(db, {
    workspaceId,
    path: filePath,
    size: text.length,
    mtime,
    ext: opts.ext ?? 'md',
    sha256: 'a'.repeat(64),
    textStatus: 'indexed',
    indexedAt: new Date(mtime).toISOString(),
  });
  insertChunks(db, id, [
    {
      kind: 'text',
      ordinal: 0,
      headingPath: '',
      lineStart: 1,
      lineEnd: 1,
      charStart: 0,
      charEnd: text.length,
      text,
      tokens: tokensForIndex(text),
    },
  ]);
  return id;
}

describe('L0 空间地图', () => {
  it('空空间给的是人话，不是空串', () => {
    const db = openIndexDb(':memory:');
    const map = buildSpatialMap(db);
    expect(map.json.empty).toBe(true);
    expect(map.text).toContain('还没有可检索的文件');
    db.close();
  });

  it('有文件：含目录计数、最近文件、索引状态，且 ≤400 字', () => {
    const db = openIndexDb(':memory:');
    const ws = upsertWorkspace(db, '/space');
    addFile(db, ws, '/space/30-创作与产物/a.md', '这是一篇文章，讲了净息差。', { mtime: Date.now() - 3600_000 });
    addFile(db, ws, '/space/20-知识资产/b.md', '知识资产笔记，讲费率。', { mtime: Date.now() - 86_400_000 });
    addFile(db, ws, '/space/20-知识资产/c.pdf', '研报正文，讲不良率。', { ext: 'pdf' });

    const map = buildSpatialMap(db);
    expect(map.json.empty).toBe(false);
    expect(map.json.indexedFiles).toBe(3);
    expect(map.json.chunks).toBe(3);
    expect(map.text).toContain('30-创作与产物');
    expect(map.text).toContain('20-知识资产 2');
    expect(map.text).toContain('已索引 3 篇');
    expect(map.text.length).toBeLessThanOrEqual(400);
    db.close();
  });
});

describe('检索裁决 verdict', () => {
  function seed(): DatabaseSync {
    const db = openIndexDb(':memory:');
    const ws = upsertWorkspace(db, '/space');
    for (let i = 1; i <= 4; i += 1) {
      addFile(db, ws, `/space/30-创作与产物/年报-${i}.md`, `净息差 1.8${i}%，手续费收入增长。`);
    }
    addFile(db, ws, '/space/30-创作与产物/其他.md', '不良率 1.12%。');
    return db;
  }

  it('命中充分 → enough + 下一步提示引用 locator', () => {
    const db = seed();
    const res = searchIndex({ db, query: '净息差', intent: 'find_fact', limit: 10 });
    expect(res.hits.length).toBeGreaterThanOrEqual(3);
    expect(res.verdict).toBe('enough');
    expect(res.coverage).toBeGreaterThanOrEqual(0.6);
    expect(res.next).toContain('locator');
    db.close();
  });

  it('只命中一条 → thin，并给「换词/放宽」建议', () => {
    const db = seed();
    const res = searchIndex({ db, query: '不良率', intent: 'find_fact', limit: 10 });
    expect(res.hits.length).toBeLessThan(3);
    expect(res.verdict).toBe('thin');
    expect(res.next).toMatch(/换词|放宽/);
    db.close();
  });

  it('零命中 → none，且提示可能没建索引', () => {
    const db = seed();
    const res = searchIndex({ db, query: '可转债回售条款', intent: 'find_fact', limit: 10 });
    expect(res.hits).toHaveLength(0);
    expect(res.verdict).toBe('none');
    expect(res.next).toMatch(/索引|换关键词/);
    db.close();
  });

  it('find_doc：文件名命中优先于正文命中', () => {
    const db = openIndexDb(':memory:');
    const ws = upsertWorkspace(db, '/space');
    // 文件名不含「平安」，正文也不含；另一个文件名命中
    addFile(db, ws, '/space/30-创作与产物/平安银行-2024年报.md', '这里只有净息差三个字。');
    addFile(db, ws, '/space/30-创作与产物/杂记.md', '平安银行 净息差 平安银行 年报');
    const res = searchIndex({ db, query: '平安银行年报', intent: 'find_doc', limit: 10 });
    expect(res.hits[0]?.path).toContain('平安银行-2024年报.md');
    db.close();
  });

  it('types 过滤只返回指定类型；since 过滤排除旧文件', () => {
    const db = openIndexDb(':memory:');
    const ws = upsertWorkspace(db, '/space');
    const old = Date.now() - 90 * 86_400_000;
    addFile(db, ws, '/space/20-知识资产/新研报.pdf', '净息差 1.83%', { ext: 'pdf', mtime: Date.now() });
    addFile(db, ws, '/space/20-知识资产/老研报.md', '净息差 1.70%', { ext: 'md', mtime: old });

    const onlyPdf = searchIndex({ db, query: '净息差', types: ['pdf'], limit: 10 });
    expect(onlyPdf.hits.every((h) => h.path.endsWith('.pdf'))).toBe(true);

    const recent = searchIndex({ db, query: '净息差', since: new Date(Date.now() - 7 * 86_400_000).toISOString(), limit: 10 });
    expect(recent.hits.every((h) => !h.path.includes('老研报'))).toBe(true);
    db.close();
  });
});
