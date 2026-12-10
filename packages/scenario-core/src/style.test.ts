import { describe, expect, it } from 'vitest';
import {
  analyzeStyle,
  composeWithStyle,
  extractProse,
  formatStyleSummary,
  MIN_STYLE_SAMPLE,
  stylePromptBlock,
} from './style';

const PARAGRAPH = [
  '我盯这条线很久了。',
  '净息差从 2.10% 压到 1.83%。',
  '这不是周期问题，是结构问题。',
  '如果负债成本继续下行，资产端定价又回不来，净息差还能撑多久？',
].join('');

const SAMPLE = `# 银行股笔记

${PARAGRAPH}

${PARAGRAPH}

> [行情] 某某银行 12.30 元 +1.2%
> 来源：腾讯（westock）；as_of 2026-12-10T08:00:00.000Z
`;

describe('正文抽取', () => {
  it('去掉标题 / 证据 blockquote / 表格 / 代码块', () => {
    const prose = extractProse(SAMPLE);
    expect(prose).not.toContain('# 银行股笔记');
    expect(prose).not.toContain('[行情]');
    expect(prose).toContain('净息差从 2.10% 压到 1.83%');
  });

  it('列表序号被去掉（列表也是正文）', () => {
    expect(extractProse('- 第一条\n- 第二条')).toBe('第一条\n第二条');
  });

  it('模板占位行不算文风样本（否则空白模板会量出「套话文风」）', () => {
    const prose = extractProse('## 一、结论\n\n（先写结论，再写论据）\n\n（待补）\n\n- （假设 1，置信度 中）\n\n真实正文一行。');
    expect(prose.trim()).toBe('真实正文一行。');
  });
});

describe('文风画像', () => {
  const profile = analyzeStyle(SAMPLE);

  it('句数/段数与短句占比按实际文本算', () => {
    expect(profile.sentences).toBe(8);
    expect(profile.paragraphs).toBe(2);
    expect(profile.shortSentenceRatio).toBe(0.75);
    expect(profile.longSentenceRatio).toBe(0);
    expect(profile.questionRatio).toBe(0.25);
    expect(profile.firstPersonRatio).toBe(0.25);
  });

  it('数字密度 > 0（样本里有 2.10% / 1.83%）', () => {
    expect(profile.numberDensity).toBeGreaterThan(0);
    expect(profile.chars).toBeGreaterThanOrEqual(MIN_STYLE_SAMPLE);
  });

  it('高频词与段首只收重复出现的（单次出现不算习惯）', () => {
    expect(profile.topBigrams.length).toBeGreaterThan(0);
    expect(profile.topBigrams).toContain('净息');
    expect(profile.openers).toEqual(['我盯这条线很']);
  });

  it('句均长度是整数、不会因为空样本崩掉', () => {
    expect(Number.isInteger(profile.avgSentenceChars)).toBe(true);
    const empty = analyzeStyle('');
    expect(empty.chars).toBe(0);
    expect(empty.avgSentenceChars).toBe(0);
    expect(empty.topBigrams).toEqual([]);
  });

  it('人话摘要带样本不足的明确提示', () => {
    expect(formatStyleSummary(analyzeStyle('太短了。'))).toContain('样本不足');
    expect(formatStyleSummary(profile)).toContain('文风画像');
  });
});

describe('注入原语', () => {
  const profile = analyzeStyle(SAMPLE);

  it('prompt 块必须带「不许照抄」与量化指标', () => {
    const block = stylePromptBlock(profile);
    expect(block).toContain('不许照抄');
    expect(block).toContain('内容必须重写');
    expect(block).toContain(`平均 ${profile.avgSentenceChars} 字`);
    expect(block).toContain('短句为主');
  });

  it('样本不足时不注入（回一句明确说明，而不是假装有画像）', () => {
    const block = stylePromptBlock(analyzeStyle('太短了。'));
    expect(block).toContain('文风样本不足');
  });

  it('composeWithStyle：无画像原样返回，有画像才追加', () => {
    expect(composeWithStyle('写一段结论', null)).toBe('写一段结论');
    expect(composeWithStyle('写一段结论', analyzeStyle('短'))).toBe('写一段结论');
    const composed = composeWithStyle('写一段结论', profile);
    expect(composed.startsWith('写一段结论')).toBe(true);
    expect(composed).toContain('【文风要求】');
  });
});
