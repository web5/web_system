import {
  formatNoticeSummary,
  normalizeQuoteCode,
  nowIso,
  parseWestockNoticeDetail,
  parseWestockNoticeList,
  type NoticeItem,
  type ToolResult,
  type ToolSpec,
} from '@scenario/core';
import { loadConfig } from '../config';
import { assertWestockCode, runWestock } from '../westock';

/**
 * data.announcement —— 公告列表 / 公告全文。
 *
 * 🔴 口径（投研里最容易错的地方）：只用**公告发布时间**（`time`）排序与展示，
 *    `update_time`（抓取/修订时间）单独保留，绝不混用 —— 否则会把事后解读当成发布时点。
 *
 * 两种模式：
 *   - list：`westock notice list <code> --limit N [--type T]`，按发布时间倒序；
 *   - detail：`westock notice detail <id>`，拿全文（默认截断 8000 字，标 truncated）。
 */

export interface AnnouncementListOutput {
  mode: 'list';
  asOf: string;
  code: string;
  source: 'westock-cli';
  sourceLabel: string;
  count: number;
  items: NoticeItem[];
  /** 最新一条的发布时间（数据时效看这个，而不是"今天"） */
  latestPublishedAt: string | null;
  warnings: string[];
  summary: string;
}

export interface AnnouncementDetailOutput {
  mode: 'detail';
  asOf: string;
  id: string;
  source: 'westock-cli';
  sourceLabel: string;
  title: string;
  publishedAt: string | null;
  body: string;
  bodyChars: number;
  truncated: boolean;
  summary: string;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
}

export async function runDataAnnouncement(
  input: unknown,
): Promise<ToolResult<AnnouncementListOutput | AnnouncementDetailOutput>> {
  const asOf = nowIso();
  const raw = asRecord(input);
  const cfg = loadConfig();

  const idRaw = typeof raw['id'] === 'string' ? raw['id'].trim() : '';

  // ① 详情模式
  if (idRaw) {
    if (!/^nos\d+$/i.test(idRaw)) {
      return { ok: false, error: `公告 ID 格式不对（应形如 nos1225686083）：${idRaw}`, as_of: asOf };
    }
    try {
      const text = await runWestock(cfg.quoteBin, ['notice', 'detail', idRaw]);
      const detail = parseWestockNoticeDetail(text, idRaw);
      if (!detail.title && detail.body.length === 0) {
        return { ok: false, error: `公告无内容：${idRaw}`, as_of: asOf };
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
          title: detail.title,
          publishedAt: detail.publishedAt,
          body: detail.body,
          bodyChars: detail.bodyChars,
          truncated: detail.truncated,
          summary: [
            `${detail.title || idRaw}`,
            `发布时间 ${detail.publishedAt ?? '未知'} · 正文 ${detail.bodyChars} 字${detail.truncated ? `（已截断到 ${detail.body.length} 字）` : ''}`,
            `来源：腾讯自选股(westock) · as_of ${asOf}`,
          ].join('\n'),
        },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message, as_of: asOf };
    }
  }

  // ② 列表模式
  const codeRaw = typeof raw['code'] === 'string' ? raw['code'].trim() : '';
  if (!codeRaw) {
    return { ok: false, error: '缺少 code（例：600309）或 id（例：nos1225686083）', as_of: asOf };
  }
  const code = normalizeQuoteCode(codeRaw);
  if (!code) return { ok: false, error: `代码不合法：${codeRaw}`, as_of: asOf };

  const limit =
    typeof raw['limit'] === 'number' && raw['limit'] > 0
      ? Math.min(Math.floor(raw['limit']), MAX_LIMIT)
      : DEFAULT_LIMIT;
  const typeArg =
    typeof raw['type'] === 'number' && raw['type'] >= 0 ? ['--type', String(Math.floor(raw['type']))] : [];

  try {
    assertWestockCode(code);
    const stdout = await runWestock(cfg.quoteBin, ['notice', 'list', code, '--limit', String(limit), ...typeArg]);
    const items = parseWestockNoticeList(stdout);
    const warnings: string[] = [];
    if (items.length === 0) warnings.push('该标的暂无公告（或该市场不支持）');
    if (items.length > 0 && items.length < limit) warnings.push(`只返回了 ${items.length} 条（请求 ${limit} 条）`);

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
        items,
        latestPublishedAt: items[0]?.publishedAt ?? null,
        warnings,
        summary: `${formatNoticeSummary(code, items)}\n来源：腾讯自选股(westock) · as_of ${asOf}`,
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, as_of: asOf };
  }
}

export const dataAnnouncementTool: ToolSpec = {
  name: 'data.announcement',
  title: '公司公告（含全文）',
  description:
    '查个股公告列表（按发布会时间倒序，发布时间与修订时间分开）或按公告 ID 拉全文（默认截断 8000 字）。发布时间口径明确，避免把事后解读当发布时点。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: '股票代码（列表模式必填）' },
      id: { type: 'string', description: '公告 ID（详情模式必填，形如 nos1225686083）' },
      limit: { type: 'number', description: `列表条数（默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}）` },
      type: { type: 'number', description: '公告类型码（0=全部，默认不传）' },
    },
    required: [],
  },
  run: runDataAnnouncement,
};
