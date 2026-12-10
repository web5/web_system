import {
  formatResearchSummary,
  normalizeQuoteCode,
  nowIso,
  parseWestockReportDetail,
  parseWestockReportList,
  type ResearchItem,
  type ToolResult,
  type ToolSpec,
} from '@scenario/core';
import { loadConfig } from '../config';
import { assertWestockCode, runWestock } from '../westock';

/**
 * data.research —— 个股研报列表 / 研报详情。
 *
 * 两种模式：
 *   - list：`westock report list <code> --limit N`，标题里的【机构】前缀抽成 institution；
 *   - detail：`westock report detail <id>`，正文默认截断 8000 字（与公告同口径）。
 *
 * 🔴 两个上游坑在解析层就顶住（见 research.ts 顶部）：
 *    「共 9999 条」是占位、返回条数比 --limit 多 1 —— 所以对外只报「收到的条数」。
 * 🔴 研报评级是卖方观点，不是本产品判断；UI 必须原样展示并带免责。
 */

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;

export interface ResearchListOutput {
  mode: 'list';
  asOf: string;
  code: string;
  source: 'westock-cli';
  sourceLabel: string;
  count: number;
  /** 上游声明的总数（9999 是占位，不可信，仅记录） */
  totalReported: number | null;
  items: ResearchItem[];
  latestPublishedAt: string | null;
  warnings: string[];
  summary: string;
  disclaimer: string;
}

export interface ResearchDetailOutput {
  mode: 'detail';
  asOf: string;
  id: string;
  source: 'westock-cli';
  sourceLabel: string;
  title: string;
  publishedAt: string | null;
  institution: string;
  body: string;
  bodyChars: number;
  truncated: boolean;
  summary: string;
  disclaimer: string;
}

const DISCLAIMER = '研报内容与评级是卖方机构观点，不代表本产品判断，不构成投资建议。';

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
}

export async function runDataResearch(
  input: unknown,
): Promise<ToolResult<ResearchListOutput | ResearchDetailOutput>> {
  const asOf = nowIso();
  const raw = asRecord(input);
  const cfg = loadConfig();

  const idRaw = typeof raw['id'] === 'string' ? raw['id'].trim() : '';

  // ① 详情模式
  if (idRaw) {
    if (!/^res\d+$/i.test(idRaw)) {
      return { ok: false, error: `研报 ID 格式不对（应形如 res849297670589）：${idRaw}`, as_of: asOf };
    }
    try {
      const text = await runWestock(cfg.quoteBin, ['report', 'detail', idRaw]);
      const detail = parseWestockReportDetail(text, idRaw);
      if (!detail.title && detail.body.length === 0) {
        return { ok: false, error: `研报无内容：${idRaw}`, as_of: asOf };
      }
      return {
        ok: true,
        as_of: asOf,
        data: {
          mode: 'detail',
          asOf,
          id: idRaw,
          source: 'westock-cli',
          sourceLabel: '腾讯自选股(westock)',
          title: detail.title || idRaw,
          publishedAt: detail.publishedAt,
          institution: detail.institution,
          body: detail.body,
          bodyChars: detail.bodyChars,
          truncated: detail.truncated,
          summary: [
            `${detail.title || idRaw}`,
            `${detail.institution || '机构未知'} · 发布 ${detail.publishedAt ?? '未知'} · 正文 ${detail.bodyChars} 字${
              detail.truncated ? `（已截断到 ${detail.body.length} 字）` : ''
            }`,
            `来源：腾讯自选股(westock) · as_of ${asOf}`,
          ].join('\n'),
          disclaimer: DISCLAIMER,
        },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message, as_of: asOf };
    }
  }

  // ② 列表模式
  const codeRaw = typeof raw['code'] === 'string' ? raw['code'].trim() : '';
  if (!codeRaw) {
    return { ok: false, error: '缺少 code（例：600519）或 id（例：res849297670589）', as_of: asOf };
  }
  const code = normalizeQuoteCode(codeRaw);
  if (!code) return { ok: false, error: `代码不合法：${codeRaw}`, as_of: asOf };

  const limit =
    typeof raw['limit'] === 'number' && raw['limit'] > 0
      ? Math.min(Math.floor(raw['limit']), MAX_LIMIT)
      : DEFAULT_LIMIT;

  try {
    assertWestockCode(code);
    const stdout = await runWestock(cfg.quoteBin, ['report', 'list', code, '--limit', String(limit)]);
    const parsed = parseWestockReportList(stdout);
    // 上游实测会多返回 1 条（--limit 3 → 4 行），按请求裁剪并说明，避免 UI 与请求数不符
    const items = parsed.items.slice(0, limit);
    const warnings: string[] = [];
    if (parsed.received > limit) {
      warnings.push(`上游返回 ${parsed.received} 条（请求 ${limit} 条），已按请求裁剪`);
    }
    if (parsed.totalReported !== null && parsed.totalReported >= 9999) {
      warnings.push('上游「共 N 条」为占位值（9999），不可用于判断总量');
    }
    if (items.length === 0) warnings.push('该标的暂无研报（或该市场不支持）');

    return {
      ok: true,
      as_of: asOf,
      data: {
        mode: 'list',
        asOf,
        code,
        source: 'westock-cli',
        sourceLabel: '腾讯自选股(westock)',
        count: items.length,
        totalReported: parsed.totalReported,
        items,
        latestPublishedAt: items[0]?.publishedAt || null,
        warnings,
        summary: `${formatResearchSummary(code, items)}\n来源：腾讯自选股(westock) · as_of ${asOf}`,
        disclaimer: DISCLAIMER,
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, as_of: asOf };
  }
}

export const dataResearchTool: ToolSpec = {
  name: 'data.research',
  title: '研报（列表 / 详情）',
  description:
    '查个股研报列表（标题里的【机构】前缀抽成 institution，含类型与评级）或按研报 ID 拉正文（默认截断 8000 字）。研报评级是卖方观点，不构成投资建议。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '股票代码（列表模式必填）' },
      id: { type: 'string', description: '研报 ID（详情模式，形如 res849297670589）' },
      limit: { type: 'number', description: `列表条数（默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}）` },
    },
    required: [],
  },
  run: runDataResearch,
};
