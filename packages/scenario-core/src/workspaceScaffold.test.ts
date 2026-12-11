import { describe, expect, it } from 'vitest';
import {
  localePack,
  normalizeLocale,
  renderReadme,
  REQUIRED_ENGLISH_PATHS,
  resolveScaffold,
  SCAFFOLD_VERSION,
} from './workspaceScaffold';

const CJK = /[\u4e00-\u9fa5]/;

describe('语言归一', () => {
  it('en 前缀 → en-US，其它 → zh-CN', () => {
    expect(normalizeLocale('en-US')).toBe('en-US');
    expect(normalizeLocale('en')).toBe('en-US');
    expect(normalizeLocale('EN-gb')).toBe('en-US');
    expect(normalizeLocale('zh-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-TW')).toBe('zh-CN');
    expect(normalizeLocale(undefined)).toBe('zh-CN');
    expect(normalizeLocale('fr-FR')).toBe('zh-CN');
  });
});

describe('中文空间清单', () => {
  const entries = resolveScaffold('zh-CN');
  const paths = entries.map((e) => e.path);

  it('一级目录按编号制，00 叫中枢', () => {
    expect(paths).toContain('00-中枢');
    expect(paths).toContain('10-工作与办公');
    expect(paths).toContain('20-知识资产');
    expect(paths).toContain('30-创作与产物');
    expect(paths).toContain('40-阅读与娱乐');
    expect(paths.some((p) => p.startsWith('模板/'))).toBe(false);
  });

  it('模板在知识资产下，不在第一层', () => {
    expect(paths).toContain('20-知识资产/模板与规范');
    expect(paths).toContain('20-知识资产/模板与规范/投研文章模板.md');
  });

  it('AI 权限：只有产物可直接写，记忆走确认，模板/收件箱只读', () => {
    const byKey = new Map(entries.map((e) => [e.key, e]));
    expect(byKey.get('creations')?.ai).toBe('write');
    expect(byKey.get('memory')?.ai).toBe('propose-write');
    expect(byKey.get('work')?.ai).toBe('propose-write');
    expect(byKey.get('templates')?.ai).toBe('read');
    expect(byKey.get('inbox')?.ai).toBe('read');
    expect(byKey.get('articleTemplate')?.ai).toBe('read');
  });

  it('文件都有内容，目录都没有 content', () => {
    for (const e of entries) {
      if (e.kind === 'file') expect(typeof e.content).toBe('string');
      else expect(e.content).toBeUndefined();
    }
  });

  it('文件路径的父目录在清单里存在', () => {
    const dirs = new Set(entries.filter((e) => e.kind === 'dir').map((e) => e.path));
    for (const e of entries) {
      if (e.kind !== 'file') continue;
      const parent = e.path.split('/').slice(0, -1).join('/');
      expect(dirs.has(parent)).toBe(true);
    }
  });

  it('key 唯一，顺序从入口到娱乐', () => {
    const keys = entries.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toBe('home');
    expect(keys).toContain('creations');
    expect(keys.indexOf('creations')).toBeLessThan(keys.indexOf('leisure'));
  });
});

describe('英文空间清单', () => {
  const entries = resolveScaffold('en-US');
  const paths = entries.map((e) => e.path);

  it('路径里没有中文（完全本地化）', () => {
    for (const p of paths) expect(p).not.toMatch(CJK);
    expect(paths).toContain('00-Hub');
    expect(paths).toContain('10-Work');
    expect(paths).toContain('20-Knowledge/Templates');
    expect(paths).toContain('30-Creations');
    expect(paths).toContain('40-Leisure');
  });

  it('用途也是英文', () => {
    for (const e of entries) expect(e.purpose).not.toMatch(CJK);
  });
});

describe('使用说明与权限表同源', () => {
  it('中文说明包含空间名、全部路径与权限标签', () => {
    const md = renderReadme('zh-CN', '我的空间');
    expect(md).toContain('方寸空间 · 我的空间');
    expect(md).toContain('00-中枢');
    expect(md).toContain('提议→确认');
    expect(md).toContain('可直接写');
    for (const p of resolveScaffold('zh-CN').map((e) => e.path)) expect(md).toContain(p);
  });

  it('英文说明没有中文，且包含关键列', () => {
    const md = renderReadme('en-US', 'My Space');
    expect(md).not.toMatch(CJK);
    expect(md).toContain('Fangcun Space · My Space');
    expect(md).toContain('30-Creations');
    expect(md).toContain('AI Read');
  });

  it('机器契约路径固定英文', () => {
    expect(REQUIRED_ENGLISH_PATHS).toEqual(['.fangcun/workspace.json', '.fangcun/scaffold.json']);
    expect(renderReadme('zh-CN', 'x')).toContain('.fangcun/workspace.json');
  });

  it('scaffold 版本是正整数', () => {
    expect(SCAFFOLD_VERSION).toBeGreaterThanOrEqual(1);
    expect(localePack('zh-CN').spaceRoot).toBe('方寸空间');
    expect(localePack('en-US').spaceRoot).toBe('Fangcun Space');
  });
});
