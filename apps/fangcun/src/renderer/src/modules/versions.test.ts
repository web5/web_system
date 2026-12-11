import { describe, expect, it } from 'vitest';
import {
  appendVersion,
  emptyIndex,
  MAX_VERSIONS,
  nextVersion,
  parseVersionIndex,
  sourceLabel,
  versionFileName,
  versionsDirOf,
} from './versions';

describe('版本索引', () => {
  it('版本号只增：取现有最大值 +1', () => {
    expect(nextVersion([])).toBe(1);
    expect(nextVersion([{ v: 1, at: '', source: 'manual', summary: '', file: 'v1.md' }])).toBe(2);
    expect(
      nextVersion([
        { v: 3, at: '', source: 'manual', summary: '', file: 'v3.md' },
        { v: 7, at: '', source: 'ai', summary: '', file: 'v7.md' },
      ]),
    ).toBe(8);
  });

  it('追加后带上文件名与来源，summary 截断 120 字', () => {
    const { index, entry } = appendVersion(emptyIndex(), {
      at: '2026-12-11T17:00:00+08:00',
      source: 'ai',
      summary: 'x'.repeat(500),
    });
    expect(entry.v).toBe(1);
    expect(entry.file).toBe('v1.md');
    expect(entry.summary.length).toBe(120);
    expect(index.items).toHaveLength(1);
  });

  it('超过上限丢最旧的索引行（文件不动）', () => {
    const items = Array.from({ length: MAX_VERSIONS }, (_, i) => ({
      v: i + 1,
      at: '',
      source: 'manual' as const,
      summary: '',
      file: versionFileName(i + 1),
    }));
    const { index } = appendVersion({ kind: 'fangcun.versions', version: 1, items }, {
      at: '',
      source: 'manual',
      summary: '',
    });
    expect(index.items).toHaveLength(MAX_VERSIONS);
    expect(index.items[0].v).toBe(2);
    expect(index.items[index.items.length - 1].v).toBe(MAX_VERSIONS + 1);
  });

  it('坏 JSON / 旧格式退化成空索引，不抛错', () => {
    expect(parseVersionIndex('not-json').items).toEqual([]);
    expect(parseVersionIndex('{}').items).toEqual([]);
    expect(parseVersionIndex('{"items":[{"v":"x"},{"v":2}]}').items).toHaveLength(1);
  });

  it('解析时补默认值与排序', () => {
    const idx = parseVersionIndex(
      JSON.stringify({ items: [{ v: 3 }, { v: 1, source: 'weird', file: 'v1.md' }] }),
    );
    expect(idx.items.map((i) => i.v)).toEqual([1, 3]);
    expect(idx.items[1].source).toBe('manual');
    expect(idx.items[0].file).toBe('v1.md');
  });

  it('目录与来源标签', () => {
    expect(versionsDirOf('/a/b/')).toBe('/a/b/.versions');
    expect(sourceLabel('ai')).toBe('AI 改写');
    expect(sourceLabel('restore')).toBe('回滚');
    expect(sourceLabel('manual')).toBe('手动保存');
  });
});
