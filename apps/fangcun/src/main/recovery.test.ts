import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bakPathFor,
  clearRecovery,
  isRecoveryNewer,
  readRecovery,
  recoveryPathFor,
  saveDraftAtomic,
  writeRecovery,
} from './recovery';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'scenariodesk-recovery-'));
});
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('路径与新旧判定', () => {
  it('备份在正文旁，恢复点在 .recovery/ 下', () => {
    const target = path.join(dir, '04-article', 'draft-v1.md');
    expect(bakPathFor(target)).toBe(`${target}.bak`);
    expect(recoveryPathFor(target)).toBe(path.join(dir, '04-article', '.recovery', 'draft-v1.md'));
  });

  it('恢复点比正文新才算需要恢复；正文不存在也算', () => {
    expect(isRecoveryNewer(2000, 1000)).toBe(true);
    expect(isRecoveryNewer(1000, 2000)).toBe(false);
    expect(isRecoveryNewer(1000, 1000)).toBe(false);
    expect(isRecoveryNewer(1000, Number.NaN)).toBe(true);
    expect(isRecoveryNewer(Number.NaN, 1000)).toBe(false);
  });
});

describe('原子保存 + 上一版备份', () => {
  it('第一次保存不产生 .bak；第二次保存的 .bak 是第一次内容', async () => {
    const target = path.join(dir, '04-article', 'draft-v1.md');
    expect((await saveDraftAtomic(target, '# 第一版')).bakWritten).toBe(false);
    expect(await readFile(target, 'utf-8')).toBe('# 第一版');

    expect((await saveDraftAtomic(target, '# 第二版')).bakWritten).toBe(true);
    expect(await readFile(target, 'utf-8')).toBe('# 第二版');
    expect(await readFile(bakPathFor(target), 'utf-8')).toBe('# 第一版');
  });

  it('不留 .tmp 残留文件（原子写）', async () => {
    const target = path.join(dir, 'a.md');
    await saveDraftAtomic(target, 'x');
    await saveDraftAtomic(target, 'y');
    const files = await readdir(dir);
    expect(files.filter((f) => f.includes('.tmp-'))).toEqual([]);
    expect(files).toContain('a.md');
    expect(files).toContain('a.md.bak');
  });
});

describe('恢复点生命周期', () => {
  it('写入 → 读取（带 newer 标记）→ 清除', async () => {
    const target = path.join(dir, '04-article', 'draft-v1.md');
    await saveDraftAtomic(target, '正文');
    // 把正文 mtime 拨旧，避免 CI 文件系统秒级精度导致 recovery 不「更新」
    const { utimes } = await import('node:fs/promises');
    const old = new Date(Date.now() - 5_000);
    await utimes(target, old, old);
    await writeRecovery(target, '未保存的内容');
    const found = await readRecovery(target);
    expect(found?.content).toBe('未保存的内容');
    expect(found?.newer).toBe(true);

    await clearRecovery(target);
    expect(await readRecovery(target)).toBeNull();
  });

  it('恢复点比正文旧时不标 newer（避免拿旧快照覆盖新正文）', async () => {
    const target = path.join(dir, 'b.md');
    await saveDraftAtomic(target, '新正文');
    await writeRecovery(target, '旧快照');
    // 把恢复点 mtime 拨旧
    const old = new Date(Date.now() - 60_000);
    const { utimes } = await import('node:fs/promises');
    await utimes(recoveryPathFor(target), old, old);
    const found = await readRecovery(target);
    expect(found?.newer).toBe(false);
  });

  it('正文不存在时，恢复点视为可恢复', async () => {
    const target = path.join(dir, 'c.md');
    await writeRecovery(target, '只有快照');
    expect((await readRecovery(target))?.newer).toBe(true);
    expect((await stat(recoveryPathFor(target))).isFile()).toBe(true);
  });
});
