import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findWorkspace, initWorkspace, manifestPath } from './workspace';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'fangcun-ws-'));
});
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const exists = async (p: string): Promise<boolean> => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

describe('中文空间初始化', () => {
  it('按清单建目录/文件，并写 manifest 与使用说明', async () => {
    const res = await initWorkspace({ root, locale: 'zh-CN', name: '我的空间' });
    const space = path.join(root, '方寸空间');

    for (const rel of ['00-中枢', '10-工作与办公', '20-知识资产', '30-创作与产物', '40-阅读与娱乐']) {
      expect(await exists(path.join(space, rel))).toBe(true);
    }
    expect(await exists(path.join(space, '00-中枢/记忆.md'))).toBe(true);
    expect(await exists(path.join(space, '20-知识资产/模板与规范/投研文章模板.md'))).toBe(true);
    expect(await exists(path.join(space, '使用说明.md'))).toBe(true);
    expect(await exists(manifestPath(space))).toBe(true);

    expect(res.manifest.locale).toBe('zh-CN');
    expect(res.manifest.paths['creations']).toBe('30-创作与产物');
    expect(res.created.length).toBeGreaterThan(5);
    expect(res.readmePath.endsWith('使用说明.md')).toBe(true);
  });

  it('幂等：二次初始化不再创建任何项，空间 id 不变', async () => {
    const first = await initWorkspace({ root, locale: 'zh-CN' });
    const second = await initWorkspace({ root, locale: 'zh-CN' });
    expect(second.created).toEqual([]);
    expect(second.existing.length).toBeGreaterThan(5);
    expect(second.manifest.id).toBe(first.manifest.id);
    expect(second.manifest.createdAt).toBe(first.manifest.createdAt);
  });

  it('不覆盖用户已有文件（正文与说明都保留）', async () => {
    const space = path.join(root, '方寸空间');
    await mkdir(path.join(space, '30-创作与产物'), { recursive: true });
    await writeFile(path.join(space, '30-创作与产物', '我的文章.md'), '# 我写的', 'utf-8');
    await writeFile(path.join(space, '使用说明.md'), '# 我自己改的说明', 'utf-8');

    await initWorkspace({ root, locale: 'zh-CN' });
    expect(await readFile(path.join(space, '30-创作与产物', '我的文章.md'), 'utf-8')).toBe('# 我写的');
    expect(await readFile(path.join(space, '使用说明.md'), 'utf-8')).toBe('# 我自己改的说明');
  });

  it('切语言不会重建目录（沿用已有 manifest 的 locale 与 paths）', async () => {
    await initWorkspace({ root, locale: 'zh-CN' });
    const again = await initWorkspace({ root, locale: 'en-US' });
    expect(again.manifest.locale).toBe('zh-CN');
    expect(again.manifest.paths['home']).toBe('00-中枢');
    expect(await exists(path.join(root, '方寸空间', '00-Hub'))).toBe(false);
    expect(again.created).toEqual([]);
  });
});

describe('英文空间初始化', () => {
  it('路径与说明全英文，manifest 记录 en-US', async () => {
    const res = await initWorkspace({ root, locale: 'en-US', name: 'My Space' });
    const space = path.join(root, 'Fangcun Space');
    for (const rel of ['00-Hub', '10-Work', '20-Knowledge', '30-Creations', '40-Leisure']) {
      expect(await exists(path.join(space, rel))).toBe(true);
    }
    expect(await exists(path.join(space, 'README.md'))).toBe(true);
    expect(res.manifest.locale).toBe('en-US');
    expect(res.manifest.paths['creations']).toBe('30-Creations');
  });
});

describe('拒绝与边界', () => {
  it('目录不存在 → 报错', async () => {
    await expect(initWorkspace({ root: path.join(root, 'nope') })).rejects.toThrow(/不存在/);
  });

  it('根是文件 → 报错', async () => {
    const file = path.join(root, 'a.txt');
    await writeFile(file, 'x');
    await expect(initWorkspace({ root: file })).rejects.toThrow(/不是目录/);
  });

  it('根是符号链接 → 拒绝', async () => {
    const real = path.join(root, 'real');
    const link = path.join(root, 'link');
    await mkdir(real);
    await symlink(real, link);
    await expect(initWorkspace({ root: link })).rejects.toThrow(/符号链接/);
  });

  it('敏感目录（.ssh）→ 拒绝', async () => {
    const ssh = path.join(root, '.ssh');
    await mkdir(ssh);
    await expect(initWorkspace({ root: ssh })).rejects.toThrow(/敏感目录/);
  });

  it('未初始化目录的 findWorkspace 返回 null', async () => {
    expect(await findWorkspace(root)).toBeNull();
  });
});
