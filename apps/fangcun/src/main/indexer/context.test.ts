import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { tokensForIndex } from '@fangcun/core';
import { insertChunks, openIndexDb, upsertFile, upsertWorkspace } from './db';
import { extractCitations, verifyCitations, citationNote } from './citations';
import { buildPrefetch, shouldPrefetch } from './prefetch';
import { getChunkContext } from './chunkContext';

/**
 * 检索上下文的第二片（spec fangcun-retrieval-context FR-3/FR-7/FR-8/FR-9）：
 * 单块取上下文、空间指代预取、引用校验。
 */

function seed(): { db: DatabaseSync; chunkIds: number[] } {
  const db = openIndexDb(':memory:');
  const ws = upsertWorkspace(db, '/space');
  const fileId = upsertFile(db, {
    workspaceId: ws,
    path: '/space/30-创作与产物/平安银行-2024年报.md',
    size: 120,
    mtime: Date.now(),
    ext: 'md',
    sha256: 'b'.repeat(64),
    textStatus: 'indexed',
    indexedAt: new Date().toISOString(),
  });
  insertChunks(db, fileId, [
    {
      kind: 'text',
      ordinal: 0,
      headingPath: '3 财务摘要',
      lineStart: 5,
      lineEnd: 7,
      charStart: 0,
      charEnd: 20,
      text: '净息差 1.83%，同比下降 12bp。',
      tokens: tokensForIndex('净息差 1.83%'),
    },
    {
      kind: 'text',
      ordinal: 1,
      headingPath: '4 风险提示',
      lineStart: 9,
      lineEnd: 11,
      charStart: 20,
      charEnd: 40,
      text: '不良率 1.12%，拨备覆盖率 261%。',
      tokens: tokensForIndex('不良率 1.12%'),
    },
  ]);
  const ids = (db.prepare('SELECT id FROM chunks ORDER BY ordinal').all() as Array<{ id: number }>).map((r) =>
    Number(r.id),
  );
  return { db, chunkIds: ids };
}

describe('引用校验', () => {
  it('抽出 locator：容忍中文括号与行内代码包裹', () => {
    const text = '结论见 `/space/30-创作与产物/平安银行-2024年报.md#L5-L7`，另见（/space/a.md#L1-L2）。';
    const refs = extractCitations(text);
    expect(refs).toHaveLength(2);
    expect(refs[0].path).toBe('/space/30-创作与产物/平安银行-2024年报.md');
    expect(refs[0].lineStart).toBe(5);
  });

  it('区间重叠就算命中；行号不重叠/文件不存在都报「待核」', () => {
    const { db } = seed();
    const ok = verifyCitations('见 /space/30-创作与产物/平安银行-2024年报.md#L6-L6', db);
    expect(ok.total).toBe(1);
    expect(ok.issues).toHaveLength(0);
    expect(citationNote(ok)).toContain('可回查');

    const bad = verifyCitations(
      '见 /space/30-创作与产物/平安银行-2024年报.md#L100-L110 和 /space/没建索引.md#L1-L2',
      db,
    );
    expect(bad.issues).toHaveLength(2);
    expect(bad.issues.map((i) => i.reason)).toEqual(['no-chunk-in-range', 'file-not-indexed']);
    expect(citationNote(bad)).toContain('引用待核');
    db.close();
  });

  it('没有引用就不发提示（不制造噪音）', () => {
    const { db } = seed();
    expect(citationNote(verifyCitations('这段没有任何引用。', db))).toBe('');
    db.close();
  });
});

describe('空间指代预取', () => {
  it('触发词识别：指代/空间名词命中，普通问句不命中', () => {
    expect(shouldPrefetch('上次那篇平安年报里净息差多少')).toBe(true);
    expect(shouldPrefetch('这份纪要的结论是什么')).toBe(true);
    expect(shouldPrefetch('今天天气怎么样')).toBe(false);
  });

  it('命中时给 ≤600 字注入块，且带 locator；不触发时返回 null', () => {
    const { db } = seed();
    const hit = buildPrefetch('上次那篇平安银行年报里净息差多少', db);
    expect(hit).not.toBeNull();
    expect(hit?.note).toContain('可能相关');
    expect(hit?.note).toContain('#L');
    expect((hit?.note.length ?? 0)).toBeLessThanOrEqual(600);
    expect(hit?.hits.length).toBeLessThanOrEqual(3);

    expect(buildPrefetch('今天天气怎么样', db)).toBeNull();
    db.close();
  });

  it('指代词不能当成检索词（去掉后再搜）', () => {
    const { db } = seed();
    const hit = buildPrefetch('这份平安银行年报讲什么', db);
    expect(hit?.note).not.toContain('这份');
    db.close();
  });
});

describe('单块取上下文（L2）', () => {
  it('返回本块 + 相邻块指针 + locator', () => {
    const { db, chunkIds } = seed();
    const first = getChunkContext(db, chunkIds[0]);
    expect(first?.locator).toContain('#L5-L7');
    expect(first?.text).toContain('净息差');
    expect(first?.prev).toBeNull();
    expect(first?.next?.headingPath).toContain('风险提示');

    const second = getChunkContext(db, chunkIds[1]);
    expect(second?.prev?.lineStart).toBe(5);
    expect(second?.next).toBeNull();
    db.close();
  });

  it('不存在的块返回 null（不抛错）', () => {
    const { db } = seed();
    expect(getChunkContext(db, 99999)).toBeNull();
    db.close();
  });
});
