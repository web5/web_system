import {
  evaluateFlowGate,
  formatFundFlowSummary,
  normalizeQuoteCode,
  nowIso,
  parseWestockFundFlow,
  type FundFlowDay,
  type ToolResult,
  type ToolSpec,
} from '@scenario/core';
import { loadConfig } from '../config';
import { assertWestockCode, runWestock } from '../westock';

/**
 * data.fundflow —— 主力资金多周期（13 关卡）。
 *
 * 口径（skill `橙子量化` 13）：
 *   - 单日资金流无意义，必须看 3/5/10/20 日累计；
 *   - 单位元 → 对外统一亿元；腾讯「主力」= 超大单 + 大单；
 *   - 判定两级：先一票否决（S3<0 / S5<0 / S20<0 且 S3>0），再按 Acc=A3/A20 分 A/B/C/D。
 *
 * 🔴 结论是「按文档规则算出来的口径」，不是投资建议；UI 必须把否决理由原样展示。
 */

const DEFAULT_WINDOW = 20;
/** 20 个交易日大约跨 4 周；多要 60% 冗余 + 10 天，覆盖长假 */
function calendarSpanDays(tradingDays: number): number {
  return Math.ceil(tradingDays * 1.6) + 10;
}

function toDateString(d: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(d);
}

export interface FundFlowOutput {
  asOf: string;
  code: string;
  source: 'westock-cli';
  sourceLabel: string;
  /** 数据最新交易日 */
  dataEnd: string | null;
  stale: boolean;
  days: number;
  stats: Array<{ window: number; sumYi: number; avgYi: number }>;
  acc: number | null;
  gate: { passed: boolean; veto: string[]; grade: string | null; gradeLabel: string | null; conclusion: string };
  recent: Array<{ date: string; mainNetFlowYi: number; close: number | null }>;
  warnings: string[];
  summary: string;
  /** 固定免责口径：规则算出来的结论，不是投资建议 */
  disclaimer: string;
}

export async function runDataFundFlow(input: unknown): Promise<ToolResult<FundFlowOutput>> {
  const asOf = nowIso();
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;

  const codeRaw = raw['code'] ?? raw['codes'];
  if (typeof codeRaw !== 'string' || codeRaw.trim().length === 0) {
    return { ok: false, error: '缺少 code（例：600309 或 sh600309）', as_of: asOf };
  }
  const code = normalizeQuoteCode(codeRaw.trim());
  if (!code) return { ok: false, error: `代码不合法：${codeRaw}`, as_of: asOf };

  const windowDays =
    typeof raw['days'] === 'number' && raw['days'] >= 3 ? Math.min(Math.floor(raw['days']), 60) : DEFAULT_WINDOW;

  const cfg = loadConfig();
  const end = new Date();
  const start = new Date(end.getTime() - calendarSpanDays(windowDays) * 86400_000);
  const args = ['fund', 'flow', code, '--start', toDateString(start), '--end', toDateString(end)];

  try {
    assertWestockCode(code);
    const stdout = await runWestock(cfg.quoteBin, args);
    const days: FundFlowDay[] = parseWestockFundFlow(stdout);
    if (days.length === 0) {
      return {
        ok: false,
        error: `资金流无数据（${code}）：CLI 返回空表或该标的无资金流（北交所个股可能不支持）`,
        as_of: asOf,
      };
    }

    const evaluated = evaluateFlowGate(days.slice(-Math.max(windowDays, 20)));
    const dataEnd = days[days.length - 1]?.date ?? null;
    const today = toDateString(end);
    const recent = days.slice(-10).map((d) => ({
      date: d.date,
      mainNetFlowYi: Math.round((d.mainNetFlow / 1e8) * 100) / 100,
      close: d.close,
    }));

    const warnings = [...evaluated.warnings];
    if (dataEnd !== today) warnings.push(`最新数据是 ${dataEnd}（不是今天），可能是非交易日或行情未更新`);

    return {
      ok: true,
      as_of: asOf,
      data: {
        asOf,
        code,
        source: 'westock-cli',
        sourceLabel: '腾讯自选股(westock)',
        dataEnd,
        stale: dataEnd !== today,
        days: evaluated.days,
        stats: evaluated.stats,
        acc: evaluated.acc,
        gate: {
          passed: evaluated.gate.passed,
          veto: evaluated.gate.veto,
          grade: evaluated.gate.grade,
          gradeLabel: evaluated.gate.gradeLabel,
          conclusion: evaluated.gate.conclusion,
        },
        recent,
        warnings,
        summary: `${formatFundFlowSummary(code, null, evaluated)}\n来源：腾讯自选股(westock) · 数据日 ${dataEnd ?? '未知'} · as_of ${asOf}`,
        disclaimer: '以上是 13 关卡规则的计算结果（口径见 skill 橙子量化/13），不构成投资建议。',
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, as_of: asOf };
  }
}

export const dataFundFlowTool: ToolSpec = {
  name: 'data.fundflow',
  title: '主力资金 13 关卡',
  description:
    '拉个股主力资金流（腾讯自选股，单位亿元），算 3/5/10/20 日累计与 Acc=A3/A20，按 13 关卡规则给出一票否决与 A/B/C/D 分级。结论是文档口径，不是投资建议。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '股票代码（6 位自动补前缀；指数不支持）' },
      days: { type: 'number', description: '统计窗口（默认 20 个交易日，最大 60）' },
    },
    required: ['code'],
  },
  run: runDataFundFlow,
};
