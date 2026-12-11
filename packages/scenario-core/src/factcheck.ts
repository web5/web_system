// factcheck（纯 TS）—— 把文章里的「论断」逐条映射回产物区的「证据块」。
//
// 为什么值得单独做：写作链里最容易自欺的一步是「结论看起来有数据支撑」。
// 这里不做语义判断（那是模型的事），只做**可核查的机械映射**：
//   1) 从正文抽出带数字/带判据词的论断句；
//   2) 从产物区里解析出证据块（`插入到文章` 落的 blockquote 自带来源、as_of、引用坐标）；
//   3) 数字能对上（含 亿/万/%/bp 单位换算）或关键词重叠够高 → 有来源；否则标「无来源」。
//
// 🔴 边界：这里说「有来源」= 该论断与某条证据在数字/用词上对得上，
//    不等于「这个论断是对的」。覆盖率低是提示作者补证据，不是判文章错。

export interface EvidenceSource {
  /** 证据类别（行情 / 主力资金 / 公告 / 检索 / 笔记） */
  kind: string;
  /** 一行摘要 */
  summary: string;
  /** 数据来源（人话） */
  source: string;
  /** 取数时刻 ISO */
  asOf: string;
  /** 数据所属时间（有就保留） */
  dataTime?: string;
  /** 引用坐标（如 `/path/a.md#L5-L7`） */
  locator?: string;
  /** 该证据块在正文里的起始行（1-based，便于回指） */
  line: number;
}

export type NumberUnit = 'pct' | 'money' | 'plain';

export interface NumberAnchor {
  /** 原文写法（如 `320 亿`） */
  raw: string;
  /** 统一到基准单位后的值：percentage point / 元 / 裸数 */
  value: number;
  unit: NumberUnit;
}

export interface Claim {
  index: number;
  text: string;
  /** 带单位或带小数的数字（日期/章节号这类噪声已过滤） */
  numbers: NumberAnchor[];
  /** 是否含可核查数字 */
  hasNumber: boolean;
}

export interface SourceMatch {
  sourceIndex: number;
  kind: string;
  summary: string;
  source: string;
  asOf: string;
  locator?: string;
  /** 命中的数字（原文写法） */
  hits: string[];
  /** 关键词重叠比例 0–1 */
  overlap: number;
  score: number;
}

export type ClaimStatus = 'verified' | 'weak' | 'unsupported';

export interface ClaimCheck {
  claim: Claim;
  status: ClaimStatus;
  matches: SourceMatch[];
  why: string;
}

export interface FactcheckResult {
  asOf: string;
  checks: ClaimCheck[];
  total: number;
  verified: number;
  weak: number;
  unsupported: number;
  /** 覆盖率 = verified / total（0–1） */
  coverage: number;
  /** 无来源的论断原文（短名单，供 UI 直接展示） */
  unverified: string[];
  summary: string;
}

const CUES = [
  '表明',
  '说明',
  '显示',
  '意味着',
  '印证',
  '证明',
  '必然',
  '唯一',
  '首次',
  '龙头',
  '领先',
  '超过',
  '低于',
  '高于',
  '转为',
  '修复',
  '反转',
  '见底',
  '见顶',
  '拐点',
  '预计',
  '预期',
  '判断',
  '核心逻辑',
  '结论',
  '下滑',
  '增长',
  '下滑',
  '亏损',
  '盈利',
];

const STOP_BIGRAMS = new Set([
  '我们',
  '你们',
  '他们',
  '这个',
  '那个',
  '这些',
  '那些',
  '一个',
  '没有',
  '不是',
  '就是',
  '因为',
  '所以',
  '但是',
  '而且',
  '以及',
  '可以',
  '需要',
  '已经',
  '还是',
  '如果',
  '那么',
  '什么',
  '怎么',
  '这样',
  '那样',
]);

// 🔴 产物区落盘时 markdown 序列化器会把方括号转义成反斜杠+方括号，所以这里两种都认
const EVIDENCE_FIRST = /^\\?\[([^\]\\]+)\\?\]\s*(.+)$/;
const EVIDENCE_META = /^来源：(.+?)(?:，数据时间 (.+?))?；as_of (\S+?)(?:，引用 (.+))?$/;

/** 把正文里 `插入到文章` 落的证据 blockquote 解析成结构化来源（同一套 HTML → Markdown 约定） */
export function parseEvidenceSources(markdown: string): EvidenceSource[] {
  const lines = String(markdown ?? '').split('\n');
  const out: EvidenceSource[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^>\s?/.test(lines[i] ?? '')) continue;
    const block: string[] = [];
    const startLine = i;
    while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
      block.push((lines[i] ?? '').replace(/^>\s?/, '').trim());
      i += 1;
    }
    i -= 1;
    const first = EVIDENCE_FIRST.exec(block[0] ?? '');
    if (!first) continue;
    const metaLine = block.find((l) => l.startsWith('来源：'));
    if (!metaLine) continue;
    const meta = EVIDENCE_META.exec(unescapeInline(metaLine));
    if (!meta) continue;
    // 摘要可能跨行（行情块一行、资金流块带 S3/S5 第二行）：非来源行的内容都并进摘要，
    // 否则「S5 +2.00 亿」这类关键数字会从核查口径里消失。
    const summary = block
      .filter((l) => l.length > 0 && l !== metaLine)
      .map((l) => (l === block[0] ? (EVIDENCE_FIRST.exec(l)?.[2] ?? l) : l))
      .join(' ')
      .trim();
    out.push({
      kind: first[1]?.trim() ?? '未知',
      summary: unescapeInline(summary),
      source: meta[1]?.trim() ?? '',
      asOf: meta[3]?.trim() ?? '',
      ...(meta[2] ? { dataTime: meta[2].trim() } : {}),
      ...(meta[4] ? { locator: meta[4].trim() } : {}),
      line: startLine + 1,
    });
  }
  return out;
}

/** 还原 markdown 序列化器加的反斜杠转义（`\\[行情\\]` → `[行情]`） */
function unescapeInline(text: string): string {
  return String(text ?? '').replace(/\\([\\`*_\[\]])/g, '$1');
}

/** 屏蔽日期/时间里的数字，避免把 `2026-12-10` 当成三个数据点 */
function maskDates(text: string): string {
  return text
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ');
}

const NUMBER_RE = /([-+]?\d[\d,]*(?:\.\d+)?)\s*(万亿|亿|万|%|％|bp|个百分点|元|倍)?/gi;

/**
 * 抽数字锚点并统一单位（元 / 百分点 / 裸数）。
 * 🔴 只保留「带单位」或「带小数」的数字：`13 关卡`、`3/5/10/20 日` 这类术语不是数据点。
 */
export function extractNumberAnchors(text: string): NumberAnchor[] {
  const masked = maskDates(String(text ?? ''));
  const out: NumberAnchor[] = [];
  const seen = new Set<string>();
  for (const m of masked.matchAll(NUMBER_RE)) {
    const rawNum = m[1] ?? '';
    const rawUnit = (m[2] ?? '').toLowerCase();
    const n = Number(rawNum.replace(/,/g, ''));
    if (!Number.isFinite(n)) continue;
    let unit: NumberUnit = 'plain';
    let value = n;
    if (rawUnit === '%' || rawUnit === '％' || rawUnit === '个百分点') {
      unit = 'pct';
    } else if (rawUnit === 'bp') {
      unit = 'pct';
      value = n / 100;
    } else if (rawUnit === '万亿') {
      unit = 'money';
      value = n * 1e12;
    } else if (rawUnit === '亿') {
      unit = 'money';
      value = n * 1e8;
    } else if (rawUnit === '万') {
      unit = 'money';
      value = n * 1e4;
    } else if (rawUnit === '元') {
      unit = 'money';
    }
    // 裸数只认带小数点的（`22.51` / `1.83`），整数裸数多半是序号/年份/章节号
    if (unit === 'plain' && !rawNum.includes('.')) continue;
    const key = `${unit}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ raw: `${rawNum}${m[2] ?? ''}`.trim(), value, unit });
  }
  return out;
}

function stripInline(text: string): string {
  return text
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim();
}

function isPlaceholder(text: string): boolean {
  return /^[（(]?\s*(待补|待写|待定|todo|tbd)/i.test(text) || /^（[^）]*）$/.test(text);
}

/**
 * 从正文抽论断句。
 * 跳过：标题、blockquote（那是证据不是论断）、表格、代码块、分隔线、「引用与数据来源」整节。
 */
export function extractClaims(markdown: string): Claim[] {
  const lines = String(markdown ?? '').split('\n');
  const claims: Claim[] = [];
  let skipUntilLevel = 0;
  let inFence = false;

  for (const rawLine of lines) {
    const line = rawLine ?? '';
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (heading) {
      const level = heading[1]?.length ?? 1;
      if (skipUntilLevel > 0 && level <= skipUntilLevel) skipUntilLevel = 0;
      if (/引用|数据来源|参考来源/.test(heading[2] ?? '')) skipUntilLevel = level;
      continue;
    }
    if (skipUntilLevel > 0) continue;
    if (/^\s*>/.test(line)) continue;
    if (/^\s*\|/.test(line)) continue;
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) continue;

    const body = stripInline(line.replace(/^\s*(?:[-*+]|\d+[.)、])\s+/, ''));
    if (body.length < 6) continue;
    // 模板里的括号说明（`（先写结论，再写论据）`/`（假设 1，置信度 中）`）是写作提示，不是论断：
    // 否则一篇文章还没写，核查面板就会报「1 条无来源」。
    if (/^[（(].*[）)]$/.test(body)) continue;

    for (const m of body.matchAll(/[^。！？!?；;\n]+[。！？!?；;]?/g)) {
      const sentence = stripInline(m[0] ?? '').trim();
      if (sentence.length < 6) continue;
      if (isPlaceholder(sentence)) continue;
      const numbers = extractNumberAnchors(sentence);
      const hasCue = CUES.some((c) => sentence.includes(c));
      if (numbers.length === 0 && !hasCue) continue;
      claims.push({ index: claims.length + 1, text: sentence, numbers, hasNumber: numbers.length > 0 });
    }
  }
  return claims;
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (const run of String(text ?? '').matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const s = run[0];
    for (let i = 0; i + 2 <= s.length; i += 1) {
      const g = s.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(g)) out.add(g);
    }
  }
  return out;
}

function overlapRatio(claimText: string, sourceText: string): number {
  const a = bigrams(claimText);
  if (a.size === 0) return 0;
  const b = bigrams(sourceText);
  let hit = 0;
  for (const g of a) if (b.has(g)) hit += 1;
  return hit / a.size;
}

function closeNumber(a: NumberAnchor, b: NumberAnchor): boolean {
  if (a.unit === b.unit) return approx(a.value, b.value);
  // 一边带单位一边不带：只有一维数值相同才算（正文常省略单位，如「净息差 1.83」）
  if (a.unit === 'plain' || b.unit === 'plain') return approx(a.value, b.value);
  // 百分点 vs 元 这类跨维度不做换算（汇率/股本不是这里该猜的东西）
  return false;
}

function approx(a: number, b: number): boolean {
  const diff = Math.abs(a - b);
  if (diff === 0) return true;
  const base = Math.max(Math.abs(a), Math.abs(b));
  return base > 0 && diff / base <= 0.02;
}

function anchorText(a: NumberAnchor): string {
  return a.raw;
}

/** 论断 × 来源 → 逐条核查结论（纯机械映射，不做语义判断） */
export function factcheck(claims: Claim[], sources: EvidenceSource[], asOf = new Date().toISOString()): FactcheckResult {
  const sourceTexts = sources.map((s) => [s.kind, s.summary, s.source, s.dataTime ?? ''].join(' '));
  const sourceAnchors = sourceTexts.map((t) => extractNumberAnchors(t));

  const checks: ClaimCheck[] = claims.map((claim) => {
    const matches: SourceMatch[] = [];
    for (let i = 0; i < sources.length; i += 1) {
      const src = sources[i] as EvidenceSource;
      const anchors = sourceAnchors[i] ?? [];
      const hits: string[] = [];
      for (const n of claim.numbers) {
        if (anchors.some((a) => closeNumber(n, a))) hits.push(anchorText(n));
      }
      const overlap = overlapRatio(claim.text, sourceTexts[i] ?? '');
      const numericScore = claim.numbers.length > 0 ? hits.length / claim.numbers.length : 0;
      const score = numericScore + overlap * 0.5;
      if (hits.length > 0 || overlap >= 0.15) {
        matches.push({
          sourceIndex: i,
          kind: src.kind,
          summary: src.summary,
          source: src.source,
          asOf: src.asOf,
          ...(src.locator ? { locator: src.locator } : {}),
          hits,
          overlap: Math.round(overlap * 100) / 100,
          score: Math.round(score * 100) / 100,
        });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    const best = matches[0];
    const allNumericHit =
      claim.numbers.length > 0 && best !== undefined && best.hits.length === claim.numbers.length;
    const someNumericHit = claim.numbers.length > 0 && (best?.hits.length ?? 0) > 0;

    let status: ClaimStatus;
    if (claim.numbers.length === 0) {
      // 纯论断：只能靠关键词重叠判「有没有在同一话题上被证据覆盖」
      status = (best?.overlap ?? 0) >= 0.35 ? 'verified' : (best?.overlap ?? 0) >= 0.15 ? 'weak' : 'unsupported';
    } else if (allNumericHit) {
      status = 'verified';
    } else if (someNumericHit || (best?.overlap ?? 0) >= 0.35) {
      status = 'weak';
    } else {
      status = 'unsupported';
    }

    const why = buildWhy(claim, best, status);
    return { claim, status, matches, why };
  });

  const verified = checks.filter((c) => c.status === 'verified').length;
  const weak = checks.filter((c) => c.status === 'weak').length;
  const unsupported = checks.filter((c) => c.status === 'unsupported').length;
  const total = checks.length;
  const coverage = total === 0 ? 0 : Math.round((verified / total) * 100) / 100;
  const unverified = checks.filter((c) => c.status === 'unsupported').map((c) => c.claim.text);

  const summary =
    total === 0
      ? '没有可核查的论断（正文里既没有带单位的数字，也没有判据句）'
      : `事实核查：${total} 条论断 · 有来源 ${verified} · 弱支撑 ${weak} · 无来源 ${unsupported}（覆盖率 ${Math.round(
          coverage * 100,
        )}%）`;

  return { asOf, checks, total, verified, weak, unsupported, coverage, unverified, summary };
}

function buildWhy(claim: Claim, best: SourceMatch | undefined, status: ClaimStatus): string {
  if (!best) {
    return claim.numbers.length > 0
      ? `数字 ${claim.numbers.map(anchorText).join(' / ')} 在产物区的证据块里没找到`
      : '没有与之相关的证据块';
  }
  const head = `[${best.kind}] ${best.summary.slice(0, 40)}`;
  if (best.hits.length > 0) {
    return `${head} · 数字命中 ${best.hits.join(' / ')}`;
  }
  if (status === 'unsupported') return '与证据块的关键词重叠不足 15%';
  return `${head} · 关键词重叠 ${Math.round(best.overlap * 100)}%`;
}

/** 一步到位：拿产物区 Markdown 直接出核查结果（UI 按钮与冒烟共用） */
export function factcheckMarkdown(markdown: string, asOf = new Date().toISOString()): FactcheckResult {
  const sources = parseEvidenceSources(markdown);
  const claims = extractClaims(markdown);
  return factcheck(claims, sources, asOf);
}

const STATUS_ICON: Record<ClaimStatus, string> = { verified: '✅', weak: '⚠️', unsupported: '❌' };

function statusLabel(status: ClaimStatus): string {
  return status === 'verified' ? '有来源' : status === 'weak' ? '弱支撑' : '无来源';
}

/** 可插入文章的「事实核查」小节（保留证据与理由，不做结论性判断） */
export function formatFactcheckMarkdown(result: FactcheckResult): string {
  const lines = [
    '## 事实核查（自动生成）',
    '',
    `> ${result.summary}`,
    `> 生成时刻 ${result.asOf}；「有来源」= 与产物区证据块在数字/用词上对得上，不代表论断正确。`,
    '',
  ];
  if (result.checks.length === 0) {
    lines.push('- （没有可核查的论断）', '');
    return lines.join('\n');
  }
  for (const check of result.checks) {
    lines.push(`- ${STATUS_ICON[check.status]} **${statusLabel(check.status)}**：${check.claim.text}`);
    lines.push(`  - ${check.why}`);
    const first = check.matches[0];
    if (first) lines.push(`  - 证据：${first.summary.slice(0, 80)}（${first.source} · as_of ${first.asOf}）`);
  }
  lines.push('');
  return lines.join('\n');
}
