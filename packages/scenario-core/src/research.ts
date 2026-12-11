// 研报（纯 TS）—— data.research 的解析。
//
// 数据源：腾讯自选股 `report list <code>` / `report detail <id>`（CLI 等价 `westock report …`）。
//
// 🔴 两个上游坑，解析层就要顶住：
//   1) `report list` 的「共 N 条」是 9999 占位，不可信；且返回条数比 `--limit` 多 1 条。
//      所以对外只保证「收到的条数」，并把声明值单独留给 warnings，不拿它做分页计算。
//   2) 机构名只出现在标题的 `【机构】` 前缀里，没有独立列 —— 这里抽出来，
//      但**保留原标题**（去掉前缀会损失信息，读者需要原文可搜）。

export interface ResearchItem {
  id: string;
  symbol: string;
  /** 原标题（含【机构】前缀，原样保留） */
  title: string;
  /** 从标题前缀抽出的机构名（抽不到为空串） */
  institution: string;
  /** 发布日（YYYY-MM-DD；上游给到时分秒时截到日） */
  publishedAt: string;
  /** 研报类型（如「季度点评」） */
  typeStr: string;
  /** 评级（如「买入」「增持」） */
  rating: string;
}

export interface ResearchListParse {
  items: ResearchItem[];
  /** 实际收到的条数（= items.length，写出来是为了让调用方别自己再数） */
  received: number;
  /** 上游声明的总数（9999 是占位，不可信，仅记录） */
  totalReported: number | null;
}

export interface ResearchDetail {
  id: string;
  title: string;
  publishedAt: string | null;
  institution: string;
  body: string;
  bodyChars: number;
  truncated: boolean;
}

/** 正文截断上限（与公告同一口径：模型只需要核心观点与盈利预测，不要整篇塞） */
export const RESEARCH_BODY_LIMIT = 8000;

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return body.split('|').map((c) => c.trim());
}

function institutionFromTitle(title: string): string {
  return /^【([^】]+)】/.exec(title)?.[1]?.trim() ?? '';
}

/** `2026-11-29 00:00:00` → `2026-11-29`（只截到日，别把 00:00:00 当发布时刻） */
function toDate(value: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m?.[1] ?? '';
}

/** `report list` 的 Markdown 表 → 研报条目（保持上游顺序：通常已按时间倒序） */
export function parseWestockReportList(markdown: string): ResearchListParse {
  const text = String(markdown ?? '');
  const totalMatch = /共\s*(\d+)\s*条/.exec(text);
  const totalReported = totalMatch ? Number(totalMatch[1]) : null;

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|') && !/^\|[\s:|-]+\|?$/.test(l));
  if (lines.length < 2) return { items: [], received: 0, totalReported };

  const header = splitRow(lines[0] ?? '');
  const idx = new Map<string, number>();
  header.forEach((h, i) => idx.set(h, i));
  const get = (row: string[], key: string): string => {
    const i = idx.get(key);
    return i === undefined ? '' : (row[i] ?? '');
  };
  if (!idx.has('id') || !idx.has('title')) return { items: [], received: 0, totalReported };

  const items: ResearchItem[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitRow(line);
    const id = get(cells, 'id');
    const title = get(cells, 'title');
    if (!id || !title) continue;
    items.push({
      id,
      symbol: get(cells, 'symbol'),
      title,
      institution: institutionFromTitle(title),
      publishedAt: toDate(get(cells, 'time')),
      typeStr: get(cells, 'typeStr'),
      rating: get(cells, 'tzpj'),
    });
  }
  return { items, received: items.length, totalReported };
}

/** `report detail` → 结构化正文（标题 / 日期 / 发布 / 机构 + 正文） */
export function parseWestockReportDetail(markdown: string, id = ''): ResearchDetail {
  const lines = String(markdown ?? '').split('\n');
  let title = '';
  let meta = '';
  const body: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!title && trimmed.startsWith('# ')) {
      title = trimmed.slice(2).trim();
      continue;
    }
    if (!meta && /^日期[:：]/.test(trimmed)) {
      meta = trimmed;
      continue;
    }
    body.push(line);
  }
  const publishedAt = /发布[:：]\s*([\d-]+\s*[\d:]*)/.exec(meta)?.[1]?.trim() ?? null;
  const institution = /机构[:：]\s*([^|]+)/.exec(meta)?.[1]?.trim() ?? institutionFromTitle(title);
  const text = body.join('\n').trim();
  const truncated = text.length > RESEARCH_BODY_LIMIT;
  const out = truncated ? text.slice(0, RESEARCH_BODY_LIMIT) : text;
  return {
    id,
    title,
    publishedAt: publishedAt ? publishedAt : null,
    institution,
    body: out,
    bodyChars: text.length,
    truncated,
  };
}

/** 人话摘要（UI 与冒烟共用） */
export function formatResearchSummary(label: string, items: ResearchItem[], limit?: number): string {
  if (items.length === 0) return `${label} 暂无研报`;
  const shown = typeof limit === 'number' ? items.slice(0, limit) : items;
  const lines = [`${label} · 研报 ${items.length} 篇`];
  for (const it of shown) {
    const orgg = it.institution ? `${it.institution} · ` : '';
    const rate = it.rating ? ` · 评级 ${it.rating}` : '';
    lines.push(`- ${it.publishedAt || '未知日期'} ${orgg}${it.title.replace(/^【[^】]+】/, '')}${rate}`);
  }
  return lines.join('\n');
}
