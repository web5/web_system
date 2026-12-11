// 文风画像（纯 TS）—— 把「这篇写得像谁」量化成可注入模型的一组约束。
//
// 为什么不用「请模仿下面的文风」这种一句话：模型对形容词不敏感，对**数字**敏感。
// 所以这里把样本拆成可数的指标（句均长度、短句占比、人称、数字密度、高频词、段首习惯），
// 再由 `stylePromptBlock` 拼成注入原语。样本来自当前产物区，不落盘、不出本机。
//
// 🔴 边界：注入的是「节奏与用词习惯」，不是原句。prompt 里必须明确写「不许照抄」，
//    否则模型最省事的做法就是把样本句子搬过去。

export interface StyleProfile {
  /** 去空白后的字数（样本规模，太小时指标不可信） */
  chars: number;
  sentences: number;
  paragraphs: number;
  /** 句均字数（四舍五入到整数） */
  avgSentenceChars: number;
  /** 短句占比：句长 ≤ 20 字 */
  shortSentenceRatio: number;
  /** 长句占比：句长 > 60 字 */
  longSentenceRatio: number;
  /** 问句占比 */
  questionRatio: number;
  /** 感叹句占比 */
  exclamationRatio: number;
  /** 第一人称（我/我们/笔者）出现的句子占比 */
  firstPersonRatio: number;
  /** 第二人称（你/你们/读者）出现的句子占比 */
  secondPersonRatio: number;
  /** 每百字数字个数 */
  numberDensity: number;
  /** 高频二字词（去停用词，最多 8 个） */
  topBigrams: string[];
  /** 常见段落开头（最多 3 个，各 6 字内） */
  openers: string[];
}

export const MIN_STYLE_SAMPLE = 120;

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
  '自己',
  '时候',
  '现在',
  '公司',
  '数据',
]);

/** 从 Markdown 里取「正文」：去标题、去 blockquote（证据块是数据不是文风）、去表格与代码 */
export function extractProse(markdown: string): string {
  const lines = String(markdown ?? '').split('\n');
  const out: string[] = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw ?? '';
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*#{1,6}\s/.test(line)) continue;
    if (/^\s*>/.test(line)) continue;
    if (/^\s*\|/.test(line)) continue;
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) continue;
    const body = line.replace(/^\s*(?:[-*+]|\d+[.)、])\s+/, '').trim();
    // 模板占位行（`（待补）`/`（假设 1，置信度 中）`）不是文风样本：
    // 否则新建的空白模板会量出一份「像模板」的文风，注入后模型写出来全是套话。
    if (/^[（(].*[）)]$/.test(body)) continue;
    out.push(body);
  }
  return out.join('\n');
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]?/g)) {
    const s = (m[0] ?? '').trim();
    if (s.length > 0) out.push(s);
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function bigramCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const run of text.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const s = run[0];
    for (let i = 0; i + 2 <= s.length; i += 1) {
      const g = s.slice(i, i + 2);
      if (STOP_BIGRAMS.has(g)) continue;
      counts.set(g, (counts.get(g) ?? 0) + 1);
    }
  }
  return counts;
}

/** 单篇文风画像（样本为空时各项为 0，不抛异常 —— UI 要能展示「还没有可分析的正文」） */
export function analyzeStyle(markdown: string): StyleProfile {
  const prose = extractProse(markdown);
  const chars = prose.replace(/\s/g, '').length;
  const sentences = splitSentences(prose);
  const paragraphs = prose
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const lengths = sentences.map((s) => s.replace(/[。！？!?；;]/g, '').length);
  const totalLen = lengths.reduce((a, b) => a + b, 0);
  const count = sentences.length;

  const ratio = (n: number): number => (count === 0 ? 0 : round2(n / count));
  const numbers = prose.match(/\d+(?:\.\d+)?/g) ?? [];

  const openerCounts = new Map<string, number>();
  for (const p of paragraphs) {
    const head = p.replace(/\s/g, '').slice(0, 6);
    if (head.length >= 2) openerCounts.set(head, (openerCounts.get(head) ?? 0) + 1);
  }

  return {
    chars,
    sentences: count,
    paragraphs: paragraphs.length,
    avgSentenceChars: count === 0 ? 0 : Math.round(totalLen / count),
    shortSentenceRatio: ratio(lengths.filter((l) => l > 0 && l <= 20).length),
    longSentenceRatio: ratio(lengths.filter((l) => l > 60).length),
    questionRatio: ratio(sentences.filter((s) => /[？?]$/.test(s)).length),
    exclamationRatio: ratio(sentences.filter((s) => /[！!]$/.test(s)).length),
    firstPersonRatio: ratio(sentences.filter((s) => /我|我们|笔者/.test(s)).length),
    secondPersonRatio: ratio(sentences.filter((s) => /你|你们|读者/.test(s)).length),
    numberDensity: chars === 0 ? 0 : round2((numbers.length / chars) * 100),
    topBigrams: [...bigramCounts(prose).entries()]
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([g]) => g),
    openers: [...openerCounts.entries()]
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([s]) => s),
  };
}

/** 人话摘要（UI 面板用） */
export function formatStyleSummary(p: StyleProfile): string {
  if (p.chars < MIN_STYLE_SAMPLE) {
    return `正文只有 ${p.chars} 字，样本不足以提取文风（至少 ${MIN_STYLE_SAMPLE} 字）`;
  }
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  return [
    `文风画像：${p.chars} 字 / ${p.sentences} 句 / ${p.paragraphs} 段`,
    `句长：平均 ${p.avgSentenceChars} 字 · 短句(≤20字) ${pct(p.shortSentenceRatio)} · 长句(>60字) ${pct(p.longSentenceRatio)}`,
    `语气：问句 ${pct(p.questionRatio)} · 感叹 ${pct(p.exclamationRatio)} · 第一人称 ${pct(p.firstPersonRatio)} · 第二人称 ${pct(p.secondPersonRatio)}`,
    `数字密度：每百字 ${p.numberDensity} 个${p.topBigrams.length > 0 ? ` · 常用词 ${p.topBigrams.join('/')}` : ''}`,
    p.openers.length > 0 ? `段落开头习惯：${p.openers.join(' / ')}` : '',
  ]
    .filter((l) => l.length > 0)
    .join('\n');
}

/**
 * 注入原语：把画像拼成一段「可直接塞进 instruction」的写作要求。
 * 🔴 必须同时带「不许照抄」与「内容重写」两句，否则模型会复述样本。
 */
export function stylePromptBlock(p: StyleProfile): string {
  if (p.chars < MIN_STYLE_SAMPLE) {
    return `（文风样本不足：正文 ${p.chars} 字 < ${MIN_STYLE_SAMPLE} 字，暂不注入文风。先写够一段再点「文风画像」。）`;
  }
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  const lines = [
    '【文风要求】下面是从我的样本文章里量出来的写作习惯，请沿用节奏与用词，但**内容必须重写，不许照抄任何原句**：',
    `- 句长：平均 ${p.avgSentenceChars} 字；短句（≤20 字）占 ${pct(p.shortSentenceRatio)}；长句（>60 字）占 ${pct(p.longSentenceRatio)}`,
    p.shortSentenceRatio >= 0.35
      ? '- 节奏：短句为主，结论句独立成句，别用长定语堆句子'
      : '- 节奏：可以写完整的长句，但每段只承载一个意思',
    `- 语气：第一人称 ${pct(p.firstPersonRatio)}，第二人称 ${pct(p.secondPersonRatio)}，问句 ${pct(p.questionRatio)}`,
    p.firstPersonRatio >= 0.2 ? '- 视角：以「我」的判断推进，不写无主语的官样陈述' : '- 视角：客观陈述为主，少用「我认为」',
    `- 数字密度：每百字 ${p.numberDensity} 个数字${p.numberDensity >= 1 ? '，保留这个密度，别用空泛形容代替数据' : '，少堆数字，用判断推进'}`,
  ];
  if (p.topBigrams.length > 0) lines.push(`- 常用词：${p.topBigrams.join('、')}（可复用，但别生硬塞）`);
  if (p.openers.length > 0) lines.push(`- 段落开头：${p.openers.join(' / ')} 这类起手`);
  lines.push('- 结构：先给结论，再给证据，最后给失效条件；不要写「综上所述」式套话。');
  return lines.join('\n');
}

/** 把画像块接在用户指令后面（UI 与冒烟共用同一份拼装） */
export function composeWithStyle(instruction: string, profile: StyleProfile | null): string {
  const text = String(instruction ?? '').trim();
  if (!profile || profile.chars < MIN_STYLE_SAMPLE) return text;
  return `${text}\n\n${stylePromptBlock(profile)}`;
}
