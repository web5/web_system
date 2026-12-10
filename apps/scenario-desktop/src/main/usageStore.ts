import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { appDir } from './config';
import { addUsage, emptyLedger, type UsageDelta, type UsageLedger } from './usage';

/**
 * 计量落盘：`~/.scenariodesk/usage.json`（权限 600）。
 * 与 config/audit 分开：重置计量不能碰配置，删配置也不该把用量清零。
 */

export function usagePath(): string {
  return path.join(appDir(), 'usage.json');
}

let cache: UsageLedger | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

function normalize(raw: unknown): UsageLedger {
  const d = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  return {
    promptTokens: num(d['promptTokens']),
    completionTokens: num(d['completionTokens']),
    calls: num(d['calls']),
    since: typeof d['since'] === 'string' ? d['since'] : new Date().toISOString(),
    updatedAt: typeof d['updatedAt'] === 'string' ? d['updatedAt'] : null,
  };
}

export async function readUsage(): Promise<UsageLedger> {
  if (cache) return cache;
  try {
    cache = normalize(JSON.parse(await readFile(usagePath(), 'utf-8')));
  } catch {
    cache = emptyLedger(new Date().toISOString());
  }
  return cache;
}

/** 串行写：并发回合不会互相覆盖（简单写链，够本机单用户） */
export async function recordUsage(delta: UsageDelta): Promise<UsageLedger> {
  const run = writeChain.then(async () => {
    const current = await readUsage();
    const next = addUsage(current, delta, new Date().toISOString());
    cache = next;
    try {
      await mkdir(appDir(), { recursive: true });
      const file = usagePath();
      await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
      await chmod(file, 0o600);
    } catch {
      // 写失败不阻断对话：内存里仍记着，下次成功会补上
    }
    return next;
  });
  writeChain = run.catch(() => undefined);
  return run;
}

export async function resetUsage(): Promise<UsageLedger> {
  const fresh = emptyLedger(new Date().toISOString());
  cache = fresh;
  try {
    await mkdir(appDir(), { recursive: true });
    const file = usagePath();
    await writeFile(file, `${JSON.stringify(fresh, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    await chmod(file, 0o600);
  } catch {
    // 忽略：内存已清零，UI 以返回值展示
  }
  return fresh;
}
