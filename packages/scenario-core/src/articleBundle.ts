// 写作链（纯 TS）—— 产物 bundle 的文章骨架与 manifest。
//
// 依据：
//   - `12-Agent交互场景模板.md` 七步循环（意图→澄清→取证→判断→注入→交付→归档）与十二原语；
//   - `11-标杆Case-投研对话到公众号文章.md` 的 bundle 目录约定（01-analysis / 02-data / 03-notes / 04-article / 05-publish）。
//
// V1 只落「一个 bundle = 一篇文章」的最小可用形态：`manifest.json` + `04-article/draft-v1.md`。
// 🔴 模板里的数据与引用必须**原样带来源与 as_of**，不许在模板阶段重写成"看起来更顺"的话术 ——
//    那一层改写属于写作者的判断，不能由模板替用户做。

export interface EvidenceInput {
  /** 数据类别：行情 / 资金流 / 公告 / 检索 */
  kind: 'quote' | 'fundflow' | 'announcement' | 'dragon' | 'research' | 'search' | 'note';
  /** 一行摘要（工具返回的 summary 首行） */
  summary: string;
  /** 数据来源（人话，如「腾讯自选股(westock)」） */
  source: string;
  /** 取数时刻 ISO */
  asOf: string;
  /** 数据所属时间（行情数据日 / 公告发布时间），没有就省略 */
  dataTime?: string;
  /** 引用定位串（如 `/path/a.md#L5-L7`） */
  locator?: string;
}

export interface ArticleBundleInput {
  /** 任务名（会成为目录名的一部分与文章标题） */
  task: string;
  /** 创建时间（ISO）；缺省由调用方给 */
  createdAt: string;
  model?: string;
  /** 已取证的数据块（可为空：先建骨架，后面边聊边插） */
  evidence?: EvidenceInput[];
}

export interface ArticleBundle {
  /** 目录名（不含 artifacts 根） */
  dirName: string;
  /** 文章标题（= 任务名） */
  title: string;
  /** 04-article/draft-v1.md 的内容 */
  draft: string;
  /** manifest.json 的内容（对象，调用方 JSON.stringify） */
  manifest: ArticleBundleManifest;
}

export interface ArticleBundleManifest {
  bundle_id: string;
  task: string;
  created_at: string;
  model?: string;
  files: string[];
  sources: Array<{ kind: EvidenceInput['kind']; source: string; as_of: string; data_time?: string; locator?: string }>;
  compliance: { disclaimer: boolean; no_advice: boolean; sources_cited: boolean };
}

const KIND_LABEL: Record<EvidenceInput['kind'], string> = {
  quote: '行情',
  fundflow: '主力资金',
  announcement: '公告',
  dragon: '龙虎榜',
  research: '研报',
  search: '检索',
  note: '笔记',
};

/** 目录名：日期 + 任务名 slug（只留中英文数字与短横，避免路径里出现奇怪字符） */
export function bundleDirName(task: string, createdAt: string): string {
  const date = createdAt.slice(0, 10);
  const slug = task
    .trim()
    .replace(/[\s/\\:*?"<>|]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${date}-${slug || 'untitled'}-${createdAt.slice(11, 16).replace(':', '')}`;
}

function evidenceLine(e: EvidenceInput): string {
  const time = e.dataTime ? `，数据时间 ${e.dataTime}` : '';
  const locator = e.locator ? `，引用 ${e.locator}` : '';
  return `- **[${KIND_LABEL[e.kind]}]** ${e.summary}（来源：${e.source}${time}；as_of ${e.asOf}${locator}）`;
}

/**
 * 生成文章骨架。
 * 结构对应七步循环的「判断 → 交付」：结论 / 证据 / 假设与失效条件 / 风险 / 引用。
 */
export function buildArticleBundle(input: ArticleBundleInput): ArticleBundle {
  const title = input.task.trim() || '未命名研究';
  const dirName = bundleDirName(title, input.createdAt);
  const evidence = input.evidence ?? [];

  const evidenceLines =
    evidence.length > 0
      ? evidence.map(evidenceLine).join('\n')
      : '- （还没有取证：先用 `/quote`、`/flow`、`/notice`、`/search` 拉数据，再点「插入到文章」）';

  const citations =
    evidence.filter((e) => e.locator).length > 0
      ? evidence
          .filter((e) => e.locator)
          .map((e, i) => `${i + 1}. ${e.summary.slice(0, 40)} —— ${e.locator}（${e.source} · as_of ${e.asOf}）`)
          .join('\n')
      : '- （暂无可回读的引用坐标）';

  const draft = [
    `# ${title}`,
    '',
    '> 一句话结论：（待补）',
    '',
    '## 一、结论',
    '',
    '（先写结论，再写论据；不要用「可能/或许」含糊带过）',
    '',
    '## 二、证据',
    '',
    evidenceLines,
    '',
    '## 三、逻辑：假设 → 证据 → 反证 → 失效条件',
    '',
    '### 假设（标置信度）',
    '',
    '- （假设 1，置信度 中）',
    '',
    '### 支持证据',
    '',
    '- （对应上文哪条证据）',
    '',
    '### 反证 / 反面可能',
    '',
    '- （我不同意自己的地方）',
    '',
    '### 失效条件（什么情况下这个判断不成立）',
    '',
    '- （价格/资金/事件口径）',
    '',
    '## 四、风险提示',
    '',
    '- 数据时效：见上文各条 as_of；非交易日/停牌会缺失，缺失不估算。',
    '- 主力资金为腾讯口径（超大单+大单），跨源数字不可直接比较。',
    '',
    '## 五、引用与数据来源',
    '',
    citations,
    '',
    '---',
    '',
    `> 本文为研究记录，不构成投资建议。数据来源：腾讯自选股（westock）/ 本地索引。生成于 ${input.createdAt}。`,
    '',
  ].join('\n');

  const manifest: ArticleBundleManifest = {
    bundle_id: dirName,
    task: title,
    created_at: input.createdAt,
    ...(input.model ? { model: input.model } : {}),
    files: ['manifest.json', '04-article/draft-v1.md'],
    sources: evidence.map((e) => ({
      kind: e.kind,
      source: e.source,
      as_of: e.asOf,
      ...(e.dataTime ? { data_time: e.dataTime } : {}),
      ...(e.locator ? { locator: e.locator } : {}),
    })),
    compliance: {
      disclaimer: true,
      no_advice: true,
      sources_cited: evidence.some((e) => Boolean(e.locator)),
    },
  };

  return { dirName, title, draft, manifest };
}

/** 从工具结果里抠出一行证据（UI 的「插入到文章」按钮用同一份逻辑，避免两处各拼一遍） */
export function evidenceFromToolResult(
  name: string,
  data: unknown,
  asOf: string,
): EvidenceInput | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as Record<string, unknown>;
  const summary = typeof d['summary'] === 'string' ? d['summary'].split('\n')[0].trim() : '';
  if (!summary) return null;

  if (name === 'data.quote') {
    const quotes = Array.isArray(d['quotes']) ? (d['quotes'] as Array<Record<string, unknown>>) : [];
    const first = quotes[0];
    return {
      kind: 'quote',
      summary: quotes.length > 1 ? `${summary}（共 ${quotes.length} 只）` : summary,
      source: String(d['sourceLabel'] ?? '腾讯'),
      asOf: String(d['asOf'] ?? asOf),
      ...(typeof d['tradeDate'] === 'string' ? { dataTime: d['tradeDate'] } : {}),
      ...(typeof first?.['code'] === 'string' ? {} : {}),
    };
  }
  if (name === 'data.fundflow') {
    return {
      kind: 'fundflow',
      summary,
      source: String(d['sourceLabel'] ?? '腾讯自选股'),
      asOf: String(d['asOf'] ?? asOf),
      ...(typeof d['dataEnd'] === 'string' ? { dataTime: d['dataEnd'] } : {}),
    };
  }
  if (name === 'data.announcement') {
    const items = Array.isArray(d['items']) ? (d['items'] as Array<Record<string, unknown>>) : [];
    const first = items[0];
    return {
      kind: 'announcement',
      summary,
      source: String(d['sourceLabel'] ?? '腾讯自选股'),
      asOf: String(d['asOf'] ?? asOf),
      ...(typeof first?.['publishedAt'] === 'string' ? { dataTime: first['publishedAt'] } : {}),
    };
  }
  if (name === 'data.dragon') {
    const records = Array.isArray(d['records']) ? (d['records'] as Array<Record<string, unknown>>) : [];
    const first = records[0];
    return {
      kind: 'dragon',
      summary: d['listed'] === false ? `${summary}（未上榜）` : summary,
      source: String(d['sourceLabel'] ?? '腾讯自选股'),
      asOf: String(d['asOf'] ?? asOf),
      ...(typeof first?.['date'] === 'string' ? { dataTime: first['date'] } : {}),
    };
  }
  if (name === 'data.research') {
    const dataTime =
      typeof d['latestPublishedAt'] === 'string'
        ? d['latestPublishedAt']
        : typeof d['publishedAt'] === 'string'
          ? d['publishedAt']
          : undefined;
    return {
      kind: 'research',
      summary,
      source: String(d['sourceLabel'] ?? '腾讯自选股'),
      asOf: String(d['asOf'] ?? asOf),
      ...(dataTime ? { dataTime } : {}),
    };
  }
  if (name === 'kb.search') {
    const hits = Array.isArray(d['hits']) ? (d['hits'] as Array<Record<string, unknown>>) : [];
    const first = hits[0];
    const citation = typeof first?.['citation'] === 'object' && first['citation'] !== null
      ? (first['citation'] as Record<string, unknown>)
      : undefined;
    return {
      kind: 'search',
      summary,
      source: '本地索引',
      asOf: String(d['asOf'] ?? asOf),
      ...(typeof citation?.['locator'] === 'string' ? { locator: citation['locator'] } : {}),
    };
  }
  return { kind: 'note', summary, source: name, asOf };
}

/** 证据块 → 可直接插进 Tiptap 的 HTML（纯文本段落，不引入富样式） */
export function evidenceToHtml(e: EvidenceInput): string {
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const time = e.dataTime ? `，数据时间 ${e.dataTime}` : '';
  const locator = e.locator ? `，引用 ${e.locator}` : '';
  return `<blockquote><p>[${KIND_LABEL[e.kind]}] ${esc(e.summary)}</p><p>来源：${esc(e.source)}${esc(time)}；as_of ${esc(e.asOf)}${esc(locator)}</p></blockquote>`;
}
