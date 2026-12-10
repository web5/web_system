// 公告（纯 TS）—— data.announcement 的解析与「发布时间」口径。
//
// 🔴 为什么单独抽一个模块：投研里最常见的错误不是「没查到公告」，而是**拿事后解读当发布时点**。
//   所以这里只认 `time`（公告发布时间），`update_time`（抓取/修订时间）单独保留、不混用；
//   列表按发布时间**倒序**输出，详情里再把标题/发布时间/正文分开。
//
// 数据源：腾讯自选股 `notice list` / `notice detail`（CLI 等价 `westock notice …`）。

export interface NoticeItem {
  /** 公告 ID（可用于拉全文） */
  id: string;
  /** 公告发布时间（YYYY-MM-DD HH:mm:ss，交易所口径） */
  publishedAt: string;
  /** 上游的抓取/修订时间；与发布时间不是一回事 */
  updatedAt: string | null;
  title: string;
  /** 公告类型码（CLI `--type` 用，0=全部） */
  type: string | null;
  /** 详情链接（上游常为空） */
  url: string | null;
}

export interface NoticeDetail {
  id: string;
  title: string;
  publishedAt: string | null;
  /** 正文（已去掉标题与日期行） */
  body: string;
  bodyChars: number;
  truncated: boolean;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return body.split('|').map((c) => c.trim());
}

/** 校验 `YYYY-MM-DD HH:mm:ss` 或 `YYYY-MM-DD` */
function isDateTime(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(\s+\d{2}:\d{2}(:\d{2})?)?$/.test(s);
}

/**
 * `notice list` 的 Markdown 表 → 公告条目（按发布时间倒序）。
 * 与行情/资金流同一套：按**表头名**取值，CLI 增删列不会静默错位。
 */
export function parseWestockNoticeList(markdown: string): NoticeItem[] {
  const lines = String(markdown ?? '')
    .split('\n')
    .filter((l) => l.trim().startsWith('|'));
  if (lines.length < 3) return [];

  const header = splitRow(lines[0]);
  const idx = new Map<string, number>();
  header.forEach((h, i) => idx.set(h, i));
  const get = (row: string[], key: string): string => {
    const i = idx.get(key);
    return i === undefined ? '' : (row[i] ?? '');
  };
  if (!idx.has('title') || !idx.has('time')) return [];

  const items: NoticeItem[] = [];
  for (const line of lines) {
    if (line === lines[0] || /^\|[\s:|-]+\|?$/.test(line)) continue;
    const cells = splitRow(line);
    if (cells.length < header.length - 2) continue;
    const publishedAt = get(cells, 'time');
    const title = get(cells, 'title');
    if (!title || !isDateTime(publishedAt)) continue;
    const updatedAt = get(cells, 'update_time');
    items.push({
      id: get(cells, 'id'),
      publishedAt,
      updatedAt: isDateTime(updatedAt) ? updatedAt : null,
      title,
      type: get(cells, 'type') || null,
      url: get(cells, 'url') || null,
    });
  }
  // 倒序：最近的公告在最前（不依赖上游顺序）
  items.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : 0));
  return items;
}

/**
 * `notice detail` 的纯文本 → 结构化。
 * 上游格式：# 标题 / 日期: YYYY-MM-DD HH:mm:ss / 正文…
 */
export function parseWestockNoticeDetail(text: string, id = '', maxChars = 8000): NoticeDetail {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  let title = '';
  let publishedAt: string | null = null;
  let bodyStart = 0;

  for (let i = 0; i < Math.min(lines.length, 6); i += 1) {
    const line = lines[i].trim();
    if (!title && line.startsWith('# ')) {
      title = line.slice(2).trim();
      bodyStart = i + 1;
      continue;
    }
    const m = /^日期[:：]\s*(.+)$/.exec(line);
    if (m) {
      publishedAt = isDateTime(m[1].trim()) ? m[1].trim() : null;
      bodyStart = i + 1;
      continue;
    }
    if (line.length > 0 && title && !m) break;
  }

  const body = lines.slice(bodyStart).join('\n').trim();
  const truncated = body.length > maxChars;
  return {
    id,
    title,
    publishedAt,
    body: truncated ? body.slice(0, maxChars) : body,
    bodyChars: body.length,
    truncated,
  };
}

/** 一条公告的一行摘要 */
export function formatNoticeLine(item: NoticeItem): string {
  return `${item.publishedAt} · ${item.title}`;
}

/** 列表摘要（UI 与冒烟共用） */
export function formatNoticeSummary(code: string, items: NoticeItem[]): string {
  if (items.length === 0) return `${code} 暂无公告`;
  const head = `${code} 最近 ${items.length} 条公告（按发布时间倒序）`;
  const lines = items.slice(0, 8).map((it) => `· ${formatNoticeLine(it)}`);
  return [head, ...lines].join('\n');
}
