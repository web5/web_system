import { copyFile, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * 草稿保存与恢复（主进程）—— 对应 spec `scenario-desktop-draft-recovery`。
 *
 * 三件事：
 *   1. **原子写**：先写 `*.tmp` 并 fsync，再 rename 覆盖 —— 崩溃/断电不会留下半截正文；
 *   2. **上一版备份**：覆盖前复制 `${target}.bak`（单份，覆盖更早的）；
 *   3. **恢复点**：编辑中每 5s 写 `04-article/.recovery/<file>`，保存成功后清除。
 *
 * 🔴 路径安全由调用方（IPC handler 的 writeGuard）保证；本模块只做文件操作，不查白名单。
 */

export function bakPathFor(target: string): string {
  return `${target}.bak`;
}

export function recoveryPathFor(target: string): string {
  return path.join(path.dirname(target), '.recovery', path.basename(target));
}

/** 恢复点是否比正文新；正文不存在时视为需要恢复 */
export function isRecoveryNewer(recoverMtimeMs: number, draftMtimeMs: number): boolean {
  if (!Number.isFinite(recoverMtimeMs)) return false;
  if (!Number.isFinite(draftMtimeMs)) return true;
  return recoverMtimeMs > draftMtimeMs;
}

async function statMs(p: string): Promise<number | null> {
  try {
    return (await stat(p)).mtimeMs;
  } catch {
    return null;
  }
}

/** 原子保存：覆盖前留 `.bak`；返回是否真的写了备份 */
export async function saveDraftAtomic(target: string, content: string): Promise<{ bakWritten: boolean }> {
  let bakWritten = false;
  const existing = await statMs(target);
  if (existing !== null) {
    try {
      await copyFile(target, bakPathFor(target));
      bakWritten = true;
    } catch {
      // 备份失败不阻断保存：宁可少一份备份，不能连正文都写不进去
    }
  }

  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const handle = await open(tmp, 'w');
  try {
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  return { bakWritten };
}

export async function writeRecovery(target: string, content: string): Promise<void> {
  const file = recoveryPathFor(target);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, content);
}

async function writeFileAtomic(target: string, content: string): Promise<void> {
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  const handle = await open(tmp, 'w');
  try {
    await handle.writeFile(content, 'utf-8');
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export async function readRecovery(target: string): Promise<{ content: string; mtime: string; newer: boolean } | null> {
  const file = recoveryPathFor(target);
  const recoverMs = await statMs(file);
  if (recoverMs === null) return null;
  let content: string;
  try {
    content = await readFile(file, 'utf-8');
  } catch {
    return null;
  }
  const draftMs = await statMs(target);
  return {
    content,
    mtime: new Date(recoverMs).toISOString(),
    newer: isRecoveryNewer(recoverMs, draftMs ?? Number.NaN),
  };
}

export async function clearRecovery(target: string): Promise<void> {
  await unlink(recoveryPathFor(target)).catch(() => undefined);
}
