import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  formatQuoteLine,
  isQuoteStale,
  nowIso,
  parseGtimgQuotes,
  parseQuoteCodes,
  parseWestockTable,
  QUOTE_SOURCE_LABEL,
  type QuoteSnapshot,
  type QuoteSource,
  type ToolResult,
  type ToolSpec,
} from '@scenario/core';
import { loadConfig, type QuoteProvider } from '../config';
import { assertAllowedHttpUrl } from '../safety/netGuard';

const execFileAsync = promisify(execFile);

/**
 * data.quote —— 行情快照（S2 第一块数据）。
 *
 * 两个通道，同一份腾讯口径：
 *   1) `westock` CLI（本机 `/Users/geekwen/.local/bin/westock quote <codes>`）：
 *      富字段（52 周高低、5/10/20/60 日涨幅），也是 skill `橙子量化` 的规范路由；
 *   2) `qt.gtimg.cn` HTTPS 直连：与 web_system `content-hub` 完全同源同字段，
 *      零依赖、免凭证，是 `auto` 模式下的兜底。
 *
 * 🔴 纪律（来自 `10-首发场景` R6 / D-38）：
 *   - 每个结果必须带 `source` + `tradeDate` + `asOf`：**数据时效不许丢**；
 *   - 跨源不混：一次调用的所有条目只来自一个源（绝不「A 拿到 B 补」）；
 *   - 缺失不估算：没拿到的代码进 `missing`，不用 0 或上次值填。
 */

export const QUOTE_TIMEOUT_MS = 8000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface DataQuoteOutput {
  asOf: string;
  source: QuoteSource;
  sourceLabel: string;
  /** 行情所属交易日（全批一致时给值；不一致给 null，并在 warnings 说明） */
  tradeDate: string | null;
  /** 交易日不是今天 → true（收盘后当天仍算 fresh） */
  stale: boolean;
  quotes: QuoteSnapshot[];
  missing: string[];
  invalid: string[];
  warnings: string[];
  /** 给人和模型看的一行摘要（同一份格式化函数，UI 不另写一套） */
  summary: string;
}

function todayInShanghai(): string {
  // 行情按北京时间算日子；用 Intl 取，避免机器时区不是 +08 时把「今天」算错
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** westock 只能收「归一化后的代码」；任何非 sh/sz/bj+6 位的参数都不许进子进程 */
function assertQuoteCodes(codes: string[]): void {
  for (const c of codes) {
    if (!/^(sh|sz|bj)\d{6}$/.test(c)) throw new Error(`非法代码进入子进程：${c}`);
  }
}

/** 调本机 westock CLI（固定二进制、无 shell、参数白名单、超时、输出上限） */
async function fetchFromWestock(bin: string, codes: string[]): Promise<QuoteSnapshot[]> {
  assertQuoteCodes(codes);
  const { stdout } = await execFileAsync(bin, ['quote', codes.join(',')], {
    timeout: QUOTE_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
    encoding: 'utf-8',
  });
  return parseWestockTable(String(stdout ?? ''));
}

/** 直连 qt.gtimg.cn（GBK，`~` 分隔）—— 域名经白名单校验 */
async function fetchFromGtimg(codes: string[]): Promise<QuoteSnapshot[]> {
  const target = `https://qt.gtimg.cn/q=${codes.join(',')}`;
  const guard = assertAllowedHttpUrl(target);
  if (!guard.ok) throw new Error(guard.error);

  const res = await fetch(guard.url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
      Referer: 'https://gu.qq.com/',
    },
    signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`行情接口 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  let text: string;
  try {
    text = new TextDecoder('gbk').decode(buf);
  } catch {
    // 数值字段都是 ASCII：中文名可能乱码，但不能因为解码器缺 GBK 就整批失败
    text = buf.toString('latin1');
  }
  return parseGtimgQuotes(text);
}

export interface QuoteFetchResult {
  source: QuoteSource;
  quotes: QuoteSnapshot[];
  warnings: string[];
  /** auto 模式换过源时说明原因（审计与 UI 都要看得见） */
  note?: string;
}

export async function fetchQuotes(
  codes: string[],
  provider: QuoteProvider,
  bin: string,
): Promise<QuoteFetchResult> {
  const warnings: string[] = [];

  if (provider !== 'gtimg') {
    const hasBin = await fileExists(bin);
    if (!hasBin && provider === 'westock') {
      throw new Error(`未找到 westock CLI（${bin}）；改用 gtimg 请设 SCENARIO_QUOTE_PROVIDER=gtimg`);
    }
    if (hasBin) {
      try {
        const quotes = await fetchFromWestock(bin, codes);
        if (quotes.length > 0) return { source: 'westock-cli', quotes, warnings };
        warnings.push('westock 返回空表，已落到 qt.gtimg.cn');
      } catch (err) {
        if (provider === 'westock') throw err;
        warnings.push(`westock 失败（${(err as Error).message}），已落到 qt.gtimg.cn`);
      }
    } else if (provider === 'auto') {
      warnings.push('未安装 westock CLI，使用 qt.gtimg.cn');
    }
  }

  const quotes = await fetchFromGtimg(codes);
  return { source: 'qt-gtimg', quotes, warnings };
}

/** 组结果：补齐 missing / invalid / 数据时效，绝不静默 */
export function buildQuoteOutput(
  requested: { codes: string[]; invalid: string[] },
  fetched: QuoteFetchResult,
  asOf: string,
): DataQuoteOutput {
  const got = new Map(fetched.quotes.map((q) => [q.code, q]));
  const quotes = requested.codes.map((c) => got.get(c)).filter((q): q is QuoteSnapshot => Boolean(q));
  const missing = requested.codes.filter((c) => !got.has(c));
  const dates = new Set(quotes.map((q) => q.tradeDate).filter((d): d is string => Boolean(d)));
  const tradeDate = dates.size === 1 ? [...dates][0] : null;
  const warnings = [...fetched.warnings];
  if (dates.size > 1) warnings.push(`返回的交易日不一致（${[...dates].join(' / ')}），tradeDate 置空`);
  if (missing.length > 0) warnings.push(`未返回：${missing.join(', ')}（停牌/退市/代码不存在）`);

  const stale = quotes.length > 0 ? quotes.every((q) => isQuoteStale(q, todayInShanghai())) : true;
  const summary =
    quotes.length === 0
      ? `没有取到行情（${requested.codes.join(',')}）`
      : `${quotes.map(formatQuoteLine).join('\n')}\n来源：${QUOTE_SOURCE_LABEL[fetched.source]} · 数据日 ${tradeDate ?? '未知'}${stale ? '（非今日）' : ''} · as_of ${asOf}`;

  return {
    asOf,
    source: fetched.source,
    sourceLabel: QUOTE_SOURCE_LABEL[fetched.source],
    tradeDate,
    stale,
    quotes,
    missing,
    invalid: requested.invalid,
    warnings,
    summary,
  };
}

export async function runDataQuote(input: unknown): Promise<ToolResult<DataQuoteOutput>> {
  const asOf = nowIso();
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const codesRaw = raw['codes'] ?? raw['code'];
  if (codesRaw === undefined || codesRaw === null || codesRaw === '') {
    return { ok: false, error: '缺少 codes（例：600309 或 sh600309,sz000001）', as_of: asOf };
  }
  const requested = parseQuoteCodes(codesRaw as string | string[]);
  if (requested.codes.length === 0) {
    return { ok: false, error: `没有合法代码：${requested.invalid.join(', ') || '(空)'}`, as_of: asOf };
  }

  const cfg = loadConfig();
  const provider: QuoteProvider =
    raw['provider'] === 'gtimg' || raw['provider'] === 'westock' || raw['provider'] === 'auto'
      ? (raw['provider'] as QuoteProvider)
      : cfg.quoteProvider;

  try {
    const fetched = await fetchQuotes(requested.codes, provider, cfg.quoteBin);
    return { ok: true, as_of: asOf, data: buildQuoteOutput(requested, fetched, asOf) };
  } catch (err) {
    return { ok: false, error: (err as Error).message, as_of: asOf };
  }
}

export const dataQuoteTool: ToolSpec = {
  name: 'data.quote',
  title: '行情快照（腾讯）',
  description:
    '查 A 股/指数实时行情快照（价格、涨跌幅、量比、换手、PE(TTM)/PB、市值；westock 通道另有 52 周高低与 5/10/20/60 日涨幅）。每个结果都带数据源、数据日与 as_of，不估算缺失值。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      codes: {
        type: 'string',
        description: '代码，逗号/空格分隔；6 位数字自动补市场前缀，指数请写 sh000001',
      },
      provider: {
        type: 'string',
        enum: ['auto', 'gtimg', 'westock'],
        description: '取数通道（默认用配置 quoteProvider）',
      },
    },
    required: ['codes'],
  },
  run: runDataQuote,
};
