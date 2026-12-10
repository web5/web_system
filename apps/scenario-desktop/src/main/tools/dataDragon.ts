import {
  aggregateSeats,
  formatLhbSummary,
  normalizeQuoteCode,
  nowIso,
  parseWestockLhb,
  type LhbRecord,
  type SeatAggregate,
  type ToolResult,
  type ToolSpec,
} from '@scenario/core';
import { loadConfig } from '../config';
import { assertWestockCode, runWestock } from '../westock';

/**
 * data.dragon —— 个股龙虎榜（S2 数据三件套之后的第四个数据工具）。
 *
 * 口径（写死在解析层，不从上游借）：
 *   - **同一天多条上榜记录是不同上榜原因，净买额不可相加**（数据源会按「日涨幅偏离 7%」
 *     「连续三日累计偏离 20%」各出一行），所以 records 按条展示，不给「合计净买」；
 *   - 席位明细先去重（买入榜/卖出榜重复），再按席位聚合买/卖；
 *   - 「机构专用」「深股通专用」是通道席位名，不是某家机构，不能当成「机构在买」的唯一证据；
 *   - 每个结果带来源 + 数据日 + as_of；没上榜是**正常结果**（listed=false），不是错误。
 *
 * 🔴 结论是交易所披露口径，不是投资建议；游资/席位标签只能作为线索。
 */

const DEFAULT_WINDOW_DAYS = 10;
const MAX_WINDOW_DAYS = 60;

function toDateString(d: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(d);
}

function toYi(yuan: number): number {
  return Math.round((yuan / 1e8) * 100) / 100;
}

export interface DragonOutput {
  asOf: string;
  code: string;
  source: 'westock-cli';
  sourceLabel: string;
  mode: 'date' | 'range';
  /** 查询窗口（range 模式给 start/end，date 模式 date 有值） */
  window: { start?: string; end?: string; date?: string };
  /** 是否上过龙虎榜（false 是正常结果） */
  listed: boolean;
  recordCount: number;
  /** 数据最新上榜日 */
  dataEnd: string | null;
  stale: boolean;
  records: Array<LhbRecord & { netBuyYi: number }>;
  /** 席位聚合（按买入金额降序） */
  seats: SeatAggregate[];
  warnings: string[];
  summary: string;
  disclaimer: string;
}

export async function runDataDragon(input: unknown): Promise<ToolResult<DragonOutput>> {
  const asOf = nowIso();
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;

  const codeRaw = typeof raw['code'] === 'string' ? raw['code'].trim() : '';
  if (!codeRaw) return { ok: false, error: '缺少 code（例：600309 或 sz002268）', as_of: asOf };
  const code = normalizeQuoteCode(codeRaw);
  if (!code) return { ok: false, error: `代码不合法：${codeRaw}`, as_of: asOf };

  const dateRaw = typeof raw['date'] === 'string' ? raw['date'].trim() : '';
  if (dateRaw && !/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
    return { ok: false, error: `date 格式应为 YYYY-MM-DD：${dateRaw}`, as_of: asOf };
  }
  const windowDays =
    typeof raw['days'] === 'number' && raw['days'] > 0
      ? Math.min(Math.floor(raw['days']), MAX_WINDOW_DAYS)
      : DEFAULT_WINDOW_DAYS;

  const cfg = loadConfig();
  const today = toDateString(new Date());
  const start = toDateString(new Date(Date.now() - windowDays * 86400_000));
  const args = dateRaw
    ? ['fund', 'lhb', code, '--date', dateRaw]
    : ['fund', 'lhb', code, '--start', start, '--end', today];

  try {
    assertWestockCode(code);
    const stdout = await runWestock(cfg.quoteBin, args);
    const parsed = parseWestockLhb(stdout);
    const records = parsed.records
      .slice()
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      .map((r) => ({ ...r, netBuyYi: toYi(r.netBuyYuan) }));
    const seats = aggregateSeats(parsed.seats);
    const dataEnd = records[0]?.date ?? null;

    const warnings: string[] = [];
    if (records.length > 1) {
      const sameDay = new Map<string, number>();
      for (const r of records) sameDay.set(r.date, (sameDay.get(r.date) ?? 0) + 1);
      if ([...sameDay.values()].some((n) => n > 1)) {
        warnings.push('同一天有多条上榜记录（不同上榜原因），净买额不可相加，已按条展示');
      }
    }
    if (dataEnd && dataEnd !== today) {
      warnings.push(`最新上榜日是 ${dataEnd}（不是今天）：龙虎榜是盘后披露，当日榜单要收盘后才出`);
    }

    const summary = `${formatLhbSummary(code, parsed)}
来源：腾讯自选股(westock) · 数据日 ${dataEnd ?? '无'} · as_of ${asOf}`;

    return {
      ok: true,
      as_of: asOf,
      data: {
        asOf,
        code,
        source: 'westock-cli',
        sourceLabel: '腾讯自选股(westock)',
        mode: dateRaw ? 'date' : 'range',
        window: dateRaw ? { date: dateRaw } : { start, end: today },
        listed: records.length > 0,
        recordCount: records.length,
        dataEnd,
        stale: records.length > 0 && dataEnd !== today,
        records,
        seats,
        warnings,
        summary,
        disclaimer:
          '龙虎榜是交易所盘后披露口径；营业部席位（含「机构专用」「深股通专用」）不等于特定主体，也不代表后续方向，不构成投资建议。',
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, as_of: asOf };
  }
}

export const dataDragonTool: ToolSpec = {
  name: 'data.dragon',
  title: '个股龙虎榜（含营业部明细）',
  description:
    '查个股龙虎榜（腾讯自选股）：上榜日、上榜原因、单条净买额，以及营业部买卖明细聚合。同一日多条记录是不同上榜原因、不可相加；未上榜是正常结果（listed=false）。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '股票代码（6 位自动补前缀，如 002268 / sz002268）' },
      date: { type: 'string', description: '指定日期 YYYY-MM-DD（不传则查最近窗口）' },
      days: { type: 'number', description: `未指定日期时的回溯天数（默认 ${DEFAULT_WINDOW_DAYS}，上限 ${MAX_WINDOW_DAYS}）` },
    },
    required: ['code'],
  },
  run: runDataDragon,
};
