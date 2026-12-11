import type { DatabaseSync } from 'node:sqlite';
import { searchIndex } from '../search';
import { corpusHashOf, parseJsonLoose, type EvalItem } from './generate';

/**
 * Index Lift：离线反事实（spec fangcun-index-evaluation FR-8）。
 *
 * 同一道题跑两遍：
 *   A = 带检索（把 top3 命中当资料给模型）
 *   B = 不带检索（明确要求凭已有知识回答，不确定就说不确定）
 * 再让 judge 配对判优劣，输出 `Index Lift = (A 胜 − B 胜) / 样本数`。
 *
 * 为什么必须这么测：模型升级、prompt 改动都会让回答变好；只有「同题、同模型、仅检索开关不同」
 * 的对照才把功劳算得清。这个函数就是那份对照。
 *
 * 成本：每题 3 次调用（A、B、judge）→ 默认 10 题 = 30 次；有 `maxCalls` 闸门。
 */

export interface AblationOptions {
  ask: (prompt: string) => Promise<string>;
  /** 最多测几道题（默认 10） */
  maxItems?: number;
  /** 每题取几条资料（默认 3） */
  topK?: number;
  /** 模型调用上限（默认 maxItems*3） */
  maxCalls?: number;
}

export interface AblationResult {
  samples: number;
  aWins: number;
  bWins: number;
  ties: number;
  /** (aWins - bWins) / samples，范围 -1..1 */
  lift: number;
  calls: number;
  corpusHash: string;
  at: string;
  /** 逐题结果（最多留 10 条，避免文件膨胀） */
  details: Array<{ id: string; query: string; winner: 'A' | 'B' | 'tie'; reason: string }>;
  skipped: string[];
}

function answerPrompt(question: string, contexts: string[]): string {
  if (contexts.length === 0) {
    return [
      '你是投研写作助手。**不要使用任何外部资料**，只凭你已有的知识回答；不确定就直说「不确定」。',
      `问题：${question}`,
      '回答（≤200 字）：',
    ].join('\n');
  }
  return [
    '你是投研写作助手。只依据下列用户本地资料回答；资料不足就直说不足，不要编。',
    `问题：${question}`,
    '资料：',
    ...contexts.map((c, i) => `${i + 1}) ${c}`),
    '回答（≤200 字）：',
  ].join('\n');
}

function judgePrompt(question: string, a: string, b: string): string {
  return [
    '判断下面两个回答哪个更可信、更具体、更贴合用户材料。不要因为更长就给分。',
    `问题：${question}`,
    `A：${a.slice(0, 800)}`,
    `B：${b.slice(0, 800)}`,
    '只输出 JSON：{"winner":"A"|"B"|"tie","reason":"一句话"}',
  ].join('\n');
}

export async function runAblation(db: DatabaseSync, items: EvalItem[], opts: AblationOptions): Promise<AblationResult> {
  const maxItems = Math.max(1, opts.maxItems ?? 10);
  const topK = Math.max(1, opts.topK ?? 3);
  const maxCalls = Math.max(3, opts.maxCalls ?? maxItems * 3);
  const picked = items.slice(0, maxItems);
  const details: AblationResult['details'] = [];
  const skipped: string[] = [];
  let calls = 0;
  let aWins = 0;
  let bWins = 0;
  let ties = 0;
  let samples = 0;

  for (const item of picked) {
    if (calls + 3 > maxCalls) {
      skipped.push(`${item.id}: 达到调用上限`);
      break;
    }
    let contexts: string[] = [];
    try {
      const res = searchIndex({ db, query: item.query, intent: item.intent, limit: topK });
      contexts = res.hits.map((h) => `${h.title}${h.headingPath ? `「${h.headingPath}」` : ''} ${h.snippet} (${h.citation.locator})`);
    } catch {
      contexts = [];
    }

    let a = '';
    let b = '';
    calls += 1;
    try {
      a = await opts.ask(answerPrompt(item.query, contexts));
    } catch (err) {
      skipped.push(`${item.id}: A 生成失败（${(err as Error).message.slice(0, 40)}）`);
      continue;
    }
    calls += 1;
    try {
      b = await opts.ask(answerPrompt(item.query, []));
    } catch (err) {
      skipped.push(`${item.id}: B 生成失败（${(err as Error).message.slice(0, 40)}）`);
      continue;
    }

    calls += 1;
    const verdictRaw = await opts.ask(judgePrompt(item.query, a, b));
    const parsed = parseJsonLoose(verdictRaw);
    const winnerRaw = String(parsed?.['winner'] ?? '').toUpperCase();
    const winner = winnerRaw === 'A' ? 'A' : winnerRaw === 'B' ? 'B' : 'tie';
    samples += 1;
    if (winner === 'A') aWins += 1;
    else if (winner === 'B') bWins += 1;
    else ties += 1;
    if (details.length < 10) {
      details.push({
        id: item.id,
        query: item.query,
        winner,
        reason: String(parsed?.['reason'] ?? '').slice(0, 120),
      });
    }
  }

  return {
    samples,
    aWins,
    bWins,
    ties,
    lift: samples > 0 ? (aWins - bWins) / samples : 0,
    calls,
    corpusHash: corpusHashOf(db),
    at: new Date().toISOString(),
    details,
    skipped,
  };
}

/** 一句话结论：给 UI/工具回灌用（不堆数字，先给判断） */
export function liftSummary(result: AblationResult): string {
  if (result.samples === 0) return '没有可测的题（可能全被调用上限跳过）';
  const pct = (n: number): string => `${Math.round((n / result.samples) * 100)}%`;
  const tag = result.lift > 0.1 ? '索引有正向贡献' : result.lift < -0.1 ? '索引没帮上（甚至拖后腿）' : '差异不显著';
  return `${tag}：A(带检索) 胜 ${result.aWins} / B(不带) 胜 ${result.bWins} / 平 ${result.ties}，Index Lift ${(
    result.lift * 100
  ).toFixed(0)}%（A 胜率 ${pct(result.aWins)}，样本 ${result.samples}）`;
}
