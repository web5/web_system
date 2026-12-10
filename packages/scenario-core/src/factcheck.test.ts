import { describe, expect, it } from 'vitest';
import { docJsonToMarkdown } from './markdown';
import {
  extractClaims,
  extractNumberAnchors,
  factcheck,
  factcheckMarkdown,
  formatFactcheckMarkdown,
  parseEvidenceSources,
} from './factcheck';

const ARTICLE = `# 万华化学（600309）投研笔记

> 一句话结论：MDI 价格触底回升，Q4 盈利有望修复。

## 一、结论

在 MDI 挂牌价连续三个月上调的背景下，公司 Q4 盈利环比修复的概率较高。

## 二、证据

> [行情] 万华化学(600309) 78.30 元 +2.35%｜PE 15.2｜市值 2458 亿
> 来源：腾讯自选股(westock)，数据时间 2026-12-10；as_of 2026-12-10T07:00:00.000Z，引用 /tmp/a.md#L1-L2

> [主力资金] 万华化学(600309) · 20 个交易日
> S3 +1.23 亿 · S5 +2.00 亿 · Acc 0.62
> 来源：腾讯自选股(westock)，数据时间 2026-12-09；as_of 2026-12-10T07:00:01.000Z

## 三、逻辑

- 连续三个月挂牌价上调，说明供给端检修确实在收缩。
- 主力资金近 5 日累计净流入 2.00 亿元，20 日累计为负，说明只能算反弹不能算反转。
- 毛利率 55.6%，同比提升 3.2 个百分点。

## 五、引用与数据来源

1. 万华化学行情 —— /tmp/a.md#L1-L2
2. 主力资金 —— 上面第二块证据
`;

describe('证据块解析（产物区 blockquote → 结构化来源）', () => {
  it('解析出类别/摘要/来源/as_of/引用坐标/行号', () => {
    const sources = parseEvidenceSources(ARTICLE);
    expect(sources).toHaveLength(2);
    expect(sources[0]?.kind).toBe('行情');
    expect(sources[0]?.summary).toContain('万华化学');
    expect(sources[0]?.dataTime).toBe('2026-12-10');
    expect(sources[0]?.asOf).toBe('2026-12-10T07:00:00.000Z');
    expect(sources[0]?.locator).toBe('/tmp/a.md#L1-L2');
    expect(sources[1]?.kind).toBe('主力资金');
    expect(sources[1]?.locator).toBeUndefined();
    expect(sources[0]?.line).toBeGreaterThan(0);
  });

  it('产物区落盘（markdown 转义方括号）后仍能解析出来', () => {
    const md = docJsonToMarkdown({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '二、证据' }] },
        {
          type: 'blockquote',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: '[行情] 万华化学(600309) 78.30 元 +2.35%' }] },
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: '来源：腾讯自选股(westock)，数据时间 2026-12-10；as_of 2026-12-10T07:00:00.000Z，引用 /tmp/a.md#L1-L2',
                },
              ],
            },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: '股价 78.30 元，涨 2.35%。' }] },
      ],
    });
    expect(md).toContain('\\[行情\\]'); // 落盘时确实被转义了
    const sources = parseEvidenceSources(md);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.summary).toContain('78.30');
    expect(factcheckMarkdown(md).checks[0]?.status).toBe('verified');
  });

  it('普通引用（没有 [类别] / 来源：结构）不当成证据', () => {
    expect(parseEvidenceSources('> 这是一句普通的引用\n> 第二行\n\n正文')).toHaveLength(0);
    expect(parseEvidenceSources('> [行情] 只有摘要没有来源行')).toHaveLength(0);
  });
});

describe('数字锚点（单位换算 + 噪声过滤）', () => {
  it('% / bp / 亿 / 万 / 元 统一到基准单位', () => {
    const anchors = extractNumberAnchors('净息差 1.83%，同比 -12bp，派现 320 亿元，费用 12.5 万元，股价 22.51 元');
    const pct = anchors.filter((a) => a.unit === 'pct');
    expect(pct.map((a) => a.value)).toEqual([1.83, -0.12]);
    const money = anchors.filter((a) => a.unit === 'money');
    expect(money.map((a) => a.value)).toEqual([320 * 1e8, 12.5 * 1e4, 22.51]);
  });

  it('整数裸数与日期不是数据点（避免把章节号/日期算进核查）', () => {
    const anchors = extractNumberAnchors('2026-12-10 第 13 关卡 3/5/10/20 日，只有 0.62 是数据');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.value).toBe(0.62);
  });

  it('千分位与正负号', () => {
    const anchors = extractNumberAnchors('成交额 1,832.5 亿元，净流出 -12.4 亿');
    expect(anchors.map((a) => Math.round(a.value))).toEqual([183250000000, -1240000000]);
  });
});

describe('论断抽取', () => {
  it('抽到带数字/判据词的句子，跳过标题、证据块、引用小节', () => {
    const claims = extractClaims(ARTICLE);
    const texts = claims.map((c) => c.text);
    expect(texts.some((t) => t.includes('2.00 亿元'))).toBe(true);
    expect(texts.some((t) => t.includes('55.6%'))).toBe(true);
    expect(texts.some((t) => t.includes('说明供给端检修'))).toBe(true);
    // 标题不进论断
    expect(texts.some((t) => t.startsWith('万华化学（600309）'))).toBe(false);
    // 证据块不是论断
    expect(texts.some((t) => t.includes('S3 +1.23'))).toBe(false);
    // 「引用与数据来源」整节跳过
    expect(texts.some((t) => t.includes('/tmp/a.md#L1-L2'))).toBe(false);
    // 占位符不算论断
    expect(texts.some((t) => t.includes('待补'))).toBe(false);
  });

  it('编号列表去掉序号；每句一条论断', () => {
    const claims = extractClaims('1. 营收同比增长 12.3%，超出我们预期。\n2. 毛利率 55.6% 基本稳定。');
    expect(claims).toHaveLength(2);
    expect(claims[0]?.text.startsWith('1.')).toBe(false);
    expect(claims[0]?.hasNumber).toBe(true);
  });

  it('模板括号说明不是论断（否则空白文章也会报「1 条无来源」）', () => {
    const claims = extractClaims('（先写结论，再写论据；不要用「可能/或许」含糊带过）\n\n（待补）');
    expect(claims).toEqual([]);
  });
});

describe('论断 → 来源映射', () => {
  const sources = parseEvidenceSources(ARTICLE);
  const claims = extractClaims(ARTICLE);

  it('数字对得上 → 有来源；编造的数字 → 无来源', () => {
    const fabricated = {
      index: 99,
      text: '毛利率 99.9%，同比提升 88.8 个百分点。',
      numbers: extractNumberAnchors('毛利率 99.9%，同比提升 88.8 个百分点。'),
      hasNumber: true,
    };
    const result = factcheck([...claims, fabricated], sources, '2026-12-10T08:00:00.000Z');
    const hit = result.checks.find((c) => c.claim.text.includes('2.00 亿元'));
    expect(hit?.status).toBe('verified');
    expect(hit?.matches[0]?.hits.some((h) => h.includes('2.00'))).toBe(true);
    const fake = result.checks.find((c) => c.claim.text.includes('99.9%'));
    expect(fake?.status).toBe('unsupported');
    expect(fake?.why).toContain('没找到');
    expect(result.total).toBe(claims.length + 1);
    expect(result.verified).toBeGreaterThanOrEqual(1);
    expect(result.coverage).toBeGreaterThan(0);
  });

  it('没有任何证据块时：全部无来源，但摘要照实说', () => {
    const result = factcheckMarkdown('# 空文章\n\n营收同比增长 12.3%，说明景气度回升。', '2026-12-10T08:00:00.000Z');
    expect(result.total).toBe(1);
    expect(result.verified).toBe(0);
    expect(result.unsupported).toBe(1);
    expect(result.summary).toContain('无来源 1');
  });

  it('没有可核查论断时给明确说明（不是沉默的 0）', () => {
    const result = factcheckMarkdown('# 只有标题\n\n（待补）\n');
    expect(result.total).toBe(0);
    expect(result.summary).toContain('没有可核查的论断');
    expect(formatFactcheckMarkdown(result)).toContain('没有可核查的论断');
  });

  it('报告可插入文章：带状态图标与证据出处', () => {
    const report = formatFactcheckMarkdown(factcheck(claims, sources, '2026-12-10T08:00:00.000Z'));
    expect(report).toContain('## 事实核查（自动生成）');
    expect(report).toContain('不代表论断正确');
    expect(report).toMatch(/[✅⚠️❌]/);
    expect(report).toContain('证据：');
  });
});
