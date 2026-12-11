import { readFile } from 'node:fs/promises';
import { applyArtifactPatches, type ArtifactEdit } from '@fangcun/core';
import { saveDraftAtomic } from './recovery';
import { assertWritablePath } from './safety/writeGuard';

/**
 * 产物补丁的应用/撤销（主进程）。
 *
 * 模型永远不直接写：只有用户在提议卡上点「应用」才到这里。
 * 校验顺序：写白名单 → 读全文 → find 唯一 → .bak + 原子写。
 * 撤销只保留最近一次（内存），进程重启后不可撤销（spec NG4）。
 */

interface ApplyInput {
  path: string;
  edits: ArtifactEdit[];
  roots: string[];
  /** 需要的授权级别（AI 应用 = ai-write） */
  level?: 'edit' | 'ai-write';
  spaceRoots?: string[];
}

export interface EditResult {
  ok: boolean;
  content?: string;
  error?: string;
  code?: string;
}

const lastBefore = new Map<string, string>();

export async function applyArtifactToFile(input: ApplyInput): Promise<EditResult> {
  const decision = await assertWritablePath(input.path, input.roots, {
    ...(input.level ? { level: input.level } : {}),
    ...(input.spaceRoots ? { spaceRoots: input.spaceRoots } : {}),
  });
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };

  let text: string;
  try {
    text = await readFile(decision.path, 'utf-8');
  } catch {
    return { ok: false, error: '读不到目标文稿' };
  }

  const patched = applyArtifactPatches(text, input.edits);
  if (!patched.ok) return { ok: false, error: patched.error };

  lastBefore.set(decision.path, text);
  await saveDraftAtomic(decision.path, patched.content);
  return { ok: true, content: patched.content };
}

export async function undoArtifactApply(input: {
  path: string;
  roots: string[];
  spaceRoots?: string[];
}): Promise<EditResult> {
  const decision = await assertWritablePath(input.path, input.roots, {
    level: 'ai-write',
    ...(input.spaceRoots ? { spaceRoots: input.spaceRoots } : {}),
  });
  if (!decision.ok) return { ok: false, code: decision.code, error: decision.error };
  const before = lastBefore.get(decision.path);
  if (before === undefined) return { ok: false, error: '没有可撤销的应用' };
  await saveDraftAtomic(decision.path, before);
  lastBefore.delete(decision.path);
  return { ok: true, content: before };
}

export function hasUndo(path: string): boolean {
  return lastBefore.size > 0 && [...lastBefore.keys()].some((k) => k.endsWith(path));
}

export function clearUndo(): void {
  lastBefore.clear();
}
