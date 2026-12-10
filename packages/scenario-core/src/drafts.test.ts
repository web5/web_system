import { describe, expect, it } from 'vitest';
import {
  applyDraftToManifest,
  draftFileName,
  draftRelativePath,
  formatDraftLine,
  listDraftVersions,
  manifestDraftFiles,
  nextDraftVersion,
  parseDraftVersion,
  type DraftManifestLike,
} from './drafts';

describe('稿号解析', () => {
  it('只认 draft-vN.md，非稿文件一律 null', () => {
    expect(parseDraftVersion('draft-v1.md')).toBe(1);
    expect(parseDraftVersion('draft-v12.md')).toBe(12);
    expect(parseDraftVersion('04-article/draft-v3.md')).toBe(3);
    expect(parseDraftVersion('DRAFT-V2.MD')).toBe(2);
    for (const bad of ['draft.md', 'draft-v0.md', 'draft-v-.md', 'draft-v1.markdown', 'notes.md', '']) {
      expect(parseDraftVersion(bad)).toBeNull();
    }
  });

  it('稿号只增不减：不补空号', () => {
    expect(listDraftVersions(['draft-v1.md', 'draft-v3.md', 'notes.md'])).toEqual([1, 3]);
    expect(nextDraftVersion(['draft-v1.md', 'draft-v3.md'])).toBe(4);
    expect(nextDraftVersion([])).toBe(1);
    expect(nextDraftVersion(['notes.md'])).toBe(1);
  });

  it('文件名与相对路径（POSIX 分隔符）', () => {
    expect(draftFileName(2)).toBe('draft-v2.md');
    expect(draftRelativePath(4)).toBe('04-article/draft-v4.md');
    expect(() => draftFileName(0)).toThrow(/正整数/);
  });
});

describe('manifest 登记新稿', () => {
  const base: DraftManifestLike = {
    files: ['manifest.json', '04-article/draft-v1.md'],
    revisions: [{ file: '04-article/draft-v1.md', created_at: '2026-12-10T00:00:00.000Z' }],
  };

  it('追加 files 与 revisions，并记下来源稿', () => {
    const next = applyDraftToManifest(base, '04-article/draft-v2.md', '2026-12-10T01:00:00.000Z', '04-article/draft-v1.md');
    expect(next.files).toEqual(['manifest.json', '04-article/draft-v1.md', '04-article/draft-v2.md']);
    expect(next.revisions).toHaveLength(2);
    expect(next.revisions?.[1]).toEqual({
      file: '04-article/draft-v2.md',
      created_at: '2026-12-10T01:00:00.000Z',
      seeded_from: '04-article/draft-v1.md',
    });
    // 不改原对象（避免调用方拿到被悄悄改过的 manifest）
    expect(base.files).toHaveLength(2);
  });

  it('幂等：重复登记不产生第二条 revisions', () => {
    const once = applyDraftToManifest(base, '04-article/draft-v2.md', '2026-12-10T01:00:00.000Z');
    const twice = applyDraftToManifest(once, '04-article/draft-v2.md', '2026-12-10T02:00:00.000Z');
    expect(twice.revisions).toHaveLength(2);
    expect(twice.revisions?.[1]?.created_at).toBe('2026-12-10T01:00:00.000Z');
  });

  it('seeded_from 等于自己时不写（避免 v1 从 v1 复制的假来源）', () => {
    const next = applyDraftToManifest(base, '04-article/draft-v1.md', 'x', '04-article/draft-v1.md');
    expect(next.revisions?.[0]).toEqual({ file: '04-article/draft-v1.md', created_at: '2026-12-10T00:00:00.000Z' });
  });
});

describe('从 files 里挑稿', () => {
  it('挑出稿并按稿号升序（与 files 写入顺序无关）', () => {
    expect(
      manifestDraftFiles(['manifest.json', '04-article/draft-v3.md', '04-article/notes.md', '04-article/draft-v1.md']),
    ).toEqual(['04-article/draft-v1.md', '04-article/draft-v3.md']);
  });

  it('状态行显示当前稿', () => {
    expect(formatDraftLine([1, 2], 2)).toBe('2 稿：v1 / v2(当前)');
    expect(formatDraftLine([])).toBe('还没有稿');
  });
});
