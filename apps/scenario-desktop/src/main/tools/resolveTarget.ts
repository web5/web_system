import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pathCandidates } from '@scenario/core';
import { expandHome, isSensitivePath } from './fileRead';

export interface ResolvedTarget {
  /** 真实存在的绝对路径 */
  path: string;
  /** 路径后面那句话（用户想对文件做的事） */
  tail: string;
}

/**
 * 把「/read 之后的一整段」解析成（存在的文件, 尾随指令）。
 *
 * 逐个试候选（整段 → 由长到短的前缀），**第一个真实存在的文件**胜出。
 * 这样 `…-成本核算 (1).md 分析下这个文件` 能拆对：路径带空格不会再被切碎。
 * 存在性只有主进程能验，所以这段逻辑放在 main，纯字符串拆分在 scenario-core（可单测）。
 */
export async function resolveReadTarget(remainder: string): Promise<ResolvedTarget | null> {
  for (const candidate of pathCandidates(remainder)) {
    const abs = path.resolve(expandHome(candidate.path));
    // 敏感路径**不要求存在**：照样交给工具去拒，这样用户/审计看到的是「凭证类路径被拒」，
    // 而不是含糊的「没找到文件」（也避免拿存在性当探测口子）。
    if (isSensitivePath(abs)) return { path: abs, tail: candidate.tail };
    try {
      const st = await stat(abs);
      if (st.isFile()) return { path: abs, tail: candidate.tail };
    } catch {
      // 不存在 → 试下一个更短的候选
    }
  }
  return null;
}
