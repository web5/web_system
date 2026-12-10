import { describe, expect, it } from 'vitest';
import {
  formatResearchSummary,
  parseWestockReportDetail,
  parseWestockReportList,
  RESEARCH_BODY_LIMIT,
} from './research';

const LIST_OUTPUT = `共 9999 条（第 1 页，每页 3 条，共 3333 页）
| type | id | src | summary | symbol | time | title | typeStr | tzpj | url |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | res849297670589 |  |  | sh600519 | 2026-11-29 00:00:00 | 【中信建投证券】贵州茅台(600519)：Q3利润略超预期 看好Q4及明年业绩表现 | 季度点评 | 买入 |  |
| 1 | res849310980222 |  |  | sh600519 | 2026-11-29 00:00:00 | 【华创证券】贵州茅台(600519)重大事项点评：分红超额兑现 改革持续深化 |  |  |  |
| 1 | res848418540533 |  |  | sh600519 | 2026-11-19 00:00:00 | 贵州茅台(600519)：利润略超预期 |  | 增持 |  |
`;

const DETAIL_OUTPUT = `# 贵州茅台(600519)：Q3利润略超预期 看好Q4及明年业绩表现

日期: 2026-11-29 | 发布: 2026-11-29 21:01:46 | 机构: 中信建投证券

核心观点
　　26Q3 飞天依托普飞放量支撑基本盘，26Q3 净利率同比略有提升。
`;

function longBody(chars: number): string {
  return '# 标题\n\n日期: 2026-11-29 | 发布: 2026-11-29 21:01:46 | 机构: 某证券\n\n' + '甲'.repeat(chars);
}

describe('研报列表解析', () => {
  const parse = parseWestockReportList(LIST_OUTPUT);

  it('条目数 = 收到的行数，机构从【】前缀抽出，日期截到日', () => {
    expect(parse.received).toBe(3);
    expect(parse.items[0]?.id).toBe('res849297670589');
    expect(parse.items[0]?.institution).toBe('中信建投证券');
    expect(parse.items[0]?.publishedAt).toBe('2026-11-29');
    expect(parse.items[0]?.rating).toBe('买入');
    expect(parse.items[0]?.typeStr).toBe('季度点评');
  });

  it('标题保留【机构】前缀（可搜原文）；没有前缀的机构为空串', () => {
    expect(parse.items[0]?.title.startsWith('【中信建投证券】')).toBe(true);
    expect(parse.items[2]?.institution).toBe('');
  });

  it('上游「共 9999 条」记为 totalReported，但不参与任何计算', () => {
    expect(parse.totalReported).toBe(9999);
    expect(parse.received).toBe(3);
  });

  it('空输出返回空列表（不抛异常）', () => {
    expect(parseWestockReportList('没有研报').items).toEqual([]);
    expect(parseWestockReportList('').received).toBe(0);
  });
});

describe('研报详情解析', () => {
  it('标题 / 发布时间 / 机构 / 正文分开取', () => {
    const detail = parseWestockReportDetail(DETAIL_OUTPUT, 'res849297670589');
    expect(detail.title).toContain('贵州茅台');
    expect(detail.publishedAt).toBe('2026-11-29 21:01:46');
    expect(detail.institution).toBe('中信建投证券');
    expect(detail.body).toContain('核心观点');
    expect(detail.body).not.toContain('日期:');
    expect(detail.truncated).toBe(false);
  });

  it('正文超上限时截断并标 truncated（bodyChars 记原始字数）', () => {
    const detail = parseWestockReportDetail(longBody(RESEARCH_BODY_LIMIT + 500));
    expect(detail.truncated).toBe(true);
    expect(detail.body.length).toBe(RESEARCH_BODY_LIMIT);
    expect(detail.bodyChars).toBe(RESEARCH_BODY_LIMIT + 500);
  });

  it('没有标题时用 id 兜底（不让 UI 出现空标题）', () => {
    const detail = parseWestockReportDetail('只有正文没有标题', 'res1');
    expect(detail.id).toBe('res1');
    expect(detail.body).toContain('只有正文');
  });
});

describe('研报摘要', () => {
  it('带机构与评级，标题去掉【】前缀便于阅读', () => {
    const text = formatResearchSummary('贵州茅台（sh600519）', parseWestockReportList(LIST_OUTPUT).items, 2);
    expect(text).toContain('研报 3 篇');
    expect(text).toContain('中信建投证券');
    expect(text).toContain('评级 买入');
    expect(text).not.toContain('【中信建投证券】');
    expect(text.split('\n')).toHaveLength(3); // 标题 + 2 条
  });

  it('空列表给明确说明', () => {
    expect(formatResearchSummary('某票', [])).toContain('暂无研报');
  });
});
