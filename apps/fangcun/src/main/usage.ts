// 本机 token 计量（纯函数）—— 「最简单的计费能力」的最小实现。
//
// 口径（A1 定案）：前期只有「平台统一体验账号」，不接服务端账单；本机按回合累计 token，
// 到额度上限就拦住并引导用户去设置里开通自己的账户。所以这里只做三件事：
//   1) 累计 prompt/completion（有服务端 usage 用服务端，没有就按字符估算并标 estimated）；
//   2) 换算「已用 / 剩余 / 是否超限」；
//   3) 给 UI 一份人能读的行。
//
// 🔴 这是**本机计量**，不是账单：重装、换机、手动重置都会归零；对外讲「体验额度」而不是「余额」。

export interface UsageLedger {
  promptTokens: number;
  completionTokens: number;
  /** 模型回合数（含失败的？不含 —— 只记真正返回了 usage 的回合） */
  calls: number;
  /** 计量起点（首次记账时间） */
  since: string;
  updatedAt: string | null;
}

export interface UsageDelta {
  promptTokens?: number;
  completionTokens?: number;
  /** 由字符数估算（UI 要标注，别让用户以为是账单） */
  estimated?: boolean;
}

export function emptyLedger(since: string): UsageLedger {
  return { promptTokens: 0, completionTokens: 0, calls: 0, since, updatedAt: null };
}

/** 记账（不修改入参）。负值/非法值按 0 处理，避免一次坏 usage 把额度算穿 */
export function addUsage(ledger: UsageLedger, delta: UsageDelta, now: string): UsageLedger {
  const p = Math.max(0, Math.floor(delta.promptTokens ?? 0));
  const c = Math.max(0, Math.floor(delta.completionTokens ?? 0));
  return {
    promptTokens: ledger.promptTokens + p,
    completionTokens: ledger.completionTokens + c,
    calls: ledger.calls + 1,
    since: ledger.since || now,
    updatedAt: now,
  };
}

export function totalTokens(ledger: UsageLedger): number {
  return ledger.promptTokens + ledger.completionTokens;
}

export function remainingTokens(ledger: UsageLedger, quota: number): number {
  return Math.max(0, quota - totalTokens(ledger));
}

/** 超限判定：已用 >= 额度。额度 <= 0 视为不限制（留给 own 模式/排障） */
export function quotaExceeded(ledger: UsageLedger, quota: number): boolean {
  if (quota <= 0) return false;
  return totalTokens(ledger) >= quota;
}

/** 字符 → token 的保守估算（中文约 1.6 字/token；宁可高估，不要把额度用穿） */
export function estimateTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 1.6);
}

export function formatTokenCount(n: number | null | undefined): string {
  const v = Math.max(0, Math.floor(Number(n ?? 0)));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

export function formatUsageLine(ledger: UsageLedger, quota?: number): string {
  const used = totalTokens(ledger);
  const base = `本机用量 ${formatTokenCount(used)}（prompt ${formatTokenCount(
    ledger.promptTokens,
  )} / completion ${formatTokenCount(ledger.completionTokens)} · ${ledger.calls} 回合）`;
  if (typeof quota !== 'number' || quota <= 0) return base;
  return `${base} · 体验额度剩余 ${formatTokenCount(remainingTokens(ledger, quota))} / ${formatTokenCount(quota)}`;
}
