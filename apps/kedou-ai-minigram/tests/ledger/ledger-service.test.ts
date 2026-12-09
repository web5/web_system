/**
 * L-3 · services/ledger.ts 单测（TDD 红→绿）
 *
 * 覆盖 300 §3.7.1 必测项 + V6/V7/V16 前端契约：
 *  - clientId/batchId = uuid v4
 *  - 元→分整数换算（含浮点边界）
 *  - occurredAtMs/clientTs 毫秒量级校验（10 位秒值拦截）
 *  - bigint string → number 转换（列表 id / occurredAtMs），id 不当 number
 *  - period 日桶 YYYY-MM-DD 格式化
 *  - summary 空桶不补 0
 *  - 分类字典按 attrs.direction 过滤 + 失败回退 CATEGORY_CODES 快照
 *  - 批量 1..5 笔前端前置拦截、整批失败不半成功
 *  - rawText 不出参（构造写单 DTO 时不带 rawText）
 *  - request() 注入 Bearer token（经 utils/request 的 storage token）
 */
import {
  uuidV4,
  yuanToCents,
  isMs,
  bigintStringToNumber,
  formatPeriodDay,
  CATEGORY_CODES,
  CATEGORY_LABELS,
  CATEGORY_FALLBACK,
  toCategoryChips,
  buildCreateEntryDto,
  buildBatchDto,
  normalizeListResponse,
  normalizeSummaryResponse,
  submitSingle,
  submitBatch,
  loadCategories,
  normalizeText,
  listEntries,
  fetchSummary,
} from '../../services/ledger';

type Env = { code?: number; message?: string; data?: any };

interface WxReqOpts {
  url?: string;
  method?: string;
  data?: any;
  header?: Record<string, string>;
  success?: (r: { statusCode: number; data: Env }) => void;
  fail?: (e: unknown) => void;
}

let lastReq: WxReqOpts | null = null;
/** 按 url 关键字返回桩响应 */
let responder: (opts: WxReqOpts) => { statusCode: number; data: Env };

const wxMock = {
  getStorageSync: jest.fn((key: string): unknown => {
    if (key === 'api_base') return 'http://local.kedouai.com';
    if (key === 'access_token') return 'Bearer-FROM-STORAGE';
    return undefined;
  }),
  setStorageSync: jest.fn(),
  removeStorageSync: jest.fn(),
  showToast: jest.fn(),
  request: jest.fn((opts: WxReqOpts) => {
    lastReq = opts;
    const r = responder(opts);
    if (opts.success) opts.success(r);
  }),
};

beforeAll(() => {
  (globalThis as unknown as { wx: unknown }).wx = wxMock;
  (globalThis as unknown as { getApp?: unknown }).getApp = () => ({ eventBus: { emit: jest.fn() } });
});

beforeEach(() => {
  jest.clearAllMocks();
  lastReq = null;
  responder = () => ({ statusCode: 200, data: { code: 0, message: 'success', data: {} } });
});

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('L-3 · 纯函数（DTO / bigint / 分换算）', () => {
  it('clientId / batchId 生成符合 uuid v4（V1 幂等键）', () => {
    const ids = Array.from({ length: 30 }, () => uuidV4());
    expect(new Set(ids).size).toBe(30);
    ids.forEach((id) => expect(id).toMatch(UUID_V4_RE));
  });

  it('元→分整数换算（35→3500、0.1→10、浮点边界 35.29→3529）', () => {
    expect(yuanToCents(35)).toBe(3500);
    expect(yuanToCents(0.1)).toBe(10);
    expect(yuanToCents('35.29')).toBe(3529);
    expect(yuanToCents(0)).toBe(0);
  });

  it('毫秒量级校验：10 位秒值拦截、13 位放行（300 §3.7.1③）', () => {
    expect(isMs(1796622271000)).toBe(true);
    expect(isMs(1780000000)).toBe(false); // 10 位秒值
    expect(isMs(1_000_000_000_000)).toBe(true);
    expect(isMs(4_100_000_000_000)).toBe(true);
    expect(isMs(4_200_000_000_000)).toBe(false);
  });

  it('bigint string → number：id 用 string 不丢精度、时间 string 转 number', () => {
    const bigId = '9007199254740993';
    expect(bigintStringToNumber(bigId)).toBe(9007199254740992); // 演示 Number 会丢精度
    expect(String(bigId)).toBe('9007199254740993'); // 故 id 保持 string
    expect(bigintStringToNumber('1796622271000')).toBe(1796622271000);
  });

  it('period 日桶 YYYY-MM-DD（+480 时区）', () => {
    // 2026-12-07T16:00:00Z = 2026-12-08 00:00 +08
    expect(formatPeriodDay(Date.parse('2026-12-07T16:00:00Z'), 480)).toBe('2026-12-08');
    expect(formatPeriodDay(Date.parse('2026-12-07T15:59:59Z'), 480)).toBe('2026-12-07');
  });
});

describe('L-3 · 分类字典（305 §4.2 / 303-V20）', () => {
  it('CATEGORY_CODES 快照为 9 支出 + 1 收入 salary，code 字面 fun/edu', () => {
    expect(CATEGORY_CODES).toHaveLength(10);
    expect(CATEGORY_CODES).toEqual(
      expect.arrayContaining(['food', 'transport', 'shopping', 'home', 'fun', 'medical', 'edu', 'social', 'other', 'salary']),
    );
    expect(CATEGORY_FALLBACK.filter((c) => c.direction === 'income').map((c) => c.code)).toEqual(['salary']);
    expect(CATEGORY_LABELS.food).toBe('餐饮');
  });

  it('toCategoryChips 按 attrs.direction 过滤 + 仅启用项 + 按 sort 升序', () => {
    const rows = [
      { value: 'food', label: '餐饮', attrs: { direction: 'expense' }, sort: 1, enabled: true },
      { value: 'salary', label: '工资', attrs: { direction: 'income' }, sort: 9, enabled: true },
      { value: 'transport', label: '交通', attrs: { direction: 'expense' }, sort: 2, enabled: true },
      { value: 'fun', label: '娱乐', attrs: { direction: 'expense' }, sort: 3, enabled: false },
    ];
    const expense = toCategoryChips(rows, 'expense');
    expect(expense.map((c) => c.code)).toEqual(['food', 'transport']); // fun 停用被排除
    expect(toCategoryChips(rows, 'income').map((c) => c.code)).toEqual(['salary']);
  });

  it('loadCategories 读 GET /api/dict/ledger_category；失败回退常量快照', async () => {
    responder = (o) =>
      o.url!.includes('/api/dict/ledger_category')
        ? {
            statusCode: 200,
            data: {
              code: 0,
              data: [{ value: 'food', label: '餐饮', attrs: { direction: 'expense' }, sort: 1 }],
            },
          }
        : { statusCode: 200, data: { code: 0, data: {} } };
    const chips = await loadCategories('expense');
    expect(chips.map((c) => c.code)).toEqual(['food']);
    expect(lastReq!.url).toContain('/api/dict/ledger_category');
    expect(lastReq!.header!.Authorization).toBe('Bearer Bearer-FROM-STORAGE'); // V request token 注入

    responder = () => { throw new Error('dict down'); };
    const fallback = await loadCategories('expense');
    expect(fallback.map((c) => c.code)).toEqual(
      expect.arrayContaining(['food', 'transport', 'other']),
    );
    expect(fallback.some((c) => c.code === 'salary')).toBe(false);
    expect(fallback).toHaveLength(9);
  });
});

describe('L-3 · 出卡 / 写库 / 批量（单笔与 batch 契约）', () => {
  const ts = 1796622271000;
  const draftEntry = {
    direction: 'expense',
    amountCents: 3500,
    categoryCode: 'food',
    occurredAtMs: ts,
    tzOffsetMin: 480,
    note: '午饭',
  };

  it('buildCreateEntryDto：clientId uuid v4、clientTs 毫秒、rawText 不出参', () => {
    const dto = buildCreateEntryDto(draftEntry as any, '今天午饭 35 元', ts);
    expect(dto.clientId).toMatch(UUID_V4_RE);
    expect(dto.clientTs).toBe(ts);
    expect(dto.occurredAtMs).toBe(ts);
    expect(dto.direction).toBe('expense');
    expect(dto.amountCents).toBe(3500);
    expect(dto.categoryCode).toBe('food');
    expect(dto.tzOffsetMin).toBe(480);
    expect(dto.source).toBe('manual');
    expect(dto.parsePath).toBe('rule');
    expect(dto.asrChannel).toBe('none');
    expect('rawText' in dto).toBe(false); // 构造写单 DTO 时零 rawText（296 §4.2）
  });

  it('buildCreateEntryDto 拦截 10 位秒值 clientTs（TC-F03）', () => {
    expect(() => buildCreateEntryDto(draftEntry as any, '', 1780000000)).toThrow(/clientTs/);
  });

  it('normalizeText 调 POST /api/ai/ledger/normalize 并注入 token', async () => {
    responder = (o) =>
      o.url!.includes('/normalize')
        ? {
            statusCode: 200,
            data: {
              code: 0,
              data: { draft: { intent: 'record', entries: [draftEntry], question: '', queryRange: '', confidence: 1 }, warnings: [] },
            },
          }
        : { statusCode: 200, data: { code: 0, data: {} } };
    const res = await normalizeText({ rawText: '今天午饭 35 元', clientTs: ts, tzOffsetMin: 480 });
    expect(lastReq!.url).toContain('/api/ai/ledger/normalize');
    expect(lastReq!.method).toBe('POST');
    expect(lastReq!.header!.Authorization).toBe('Bearer Bearer-FROM-STORAGE');
    expect((lastReq!.data as any).clientTs).toBe(ts);
    expect(res.draft.entries[0].amountCents).toBe(3500);
  });

  it('buildBatchDto：batchId uuid v4，1..5 笔，超 5 前端前置拦截', () => {
    const ok = buildBatchDto(Array.from({ length: 5 }, () => draftEntry as any), ts);
    expect(ok.batchId).toMatch(UUID_V4_RE);
    expect(ok.entries).toHaveLength(5);
    expect(ok.entries[0].clientId).toMatch(UUID_V4_RE);
    expect(() => buildBatchDto([], ts)).toThrow(/1..5|至少|1 笔|entries/);
    expect(() => buildBatchDto(Array.from({ length: 6 }, () => draftEntry as any), ts)).toThrow(/5|上限/);
  });

  it('submitSingle / submitBatch 解包 {code,data}；code!=0 抛错', async () => {
    responder = () => ({ statusCode: 200, data: { code: 0, message: 'success', data: { id: '9007199254740993', idempotentHit: false } } });
    const one = await submitSingle(buildCreateEntryDto(draftEntry as any, '', ts));
    expect(one.id).toBe('9007199254740993'); // string，未 Number 化
    expect(typeof one.id).toBe('string');

    responder = () => ({ statusCode: 400, data: { code: 4000, message: '第 2 笔不合法', data: { failedIndexes: [1] } } });
    await expect(submitBatch(buildBatchDto([draftEntry as any, draftEntry as any], ts))).rejects.toMatchObject({
      code: 4000,
      failedIndexes: [1],
    });
  });
});

describe('L-3 · 列表 / 统计前端消费（V6/V7）', () => {
  it('normalizeListResponse：id 保 string、occurredAtMs string→number、无 rawText 字段依赖', () => {
    const raw = {
      items: [
        { id: '9007199254740993', clientId: 'c1', direction: 'expense', amountCents: 3500, categoryCode: 'food', note: '午饭', occurredAtMs: '1796622271000', clientTs: '1796622271000', source: 'manual', createdAt: '2026-12-07' },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    };
    const out = normalizeListResponse(raw);
    expect(out.items[0].id).toBe('9007199254740993');
    expect(typeof out.items[0].id).toBe('string');
    expect(out.items[0].occurredAtMs).toBe(1796622271000);
    expect(out.total).toBe(1);
    expect('rawText' in (out.items[0] as any)).toBe(false);
  });

  it('listEntries 拼 query：fromMs/toMs/categoryCode/direction/limit/offset', async () => {
    responder = () => ({ statusCode: 200, data: { code: 0, data: { items: [], total: 0, limit: 20, offset: 0 } } });
    await listEntries({ fromMs: 1_796_535_871_000, toMs: 1_796_622_271_000, categoryCode: 'food', direction: 'expense', limit: 20, offset: 0 });
    const url = lastReq!.url!;
    expect(url).toContain('/api/ai/ledger/entries?');
    expect(url).toContain('fromMs=1796535871000');
    expect(url).toContain('categoryCode=food');
    expect(url).toContain('direction=expense');
    expect(lastReq!.header!.Authorization).toBe('Bearer Bearer-FROM-STORAGE');
  });

  it('normalizeSummaryResponse：双 groupBy 透传、period 日桶 key、空桶不补 0', () => {
    const cat = normalizeSummaryResponse({ groupBy: 'category', totalCents: 3500, count: 1, buckets: [{ key: 'food', amountCents: 3500, count: 1 }] });
    expect(cat.groupBy).toBe('category');
    expect(cat.buckets).toHaveLength(1); // 9 未出现的类目不补 0
    const per = normalizeSummaryResponse({ groupBy: 'period', totalCents: 3500, count: 1, buckets: [{ key: '2026-12-07', amountCents: 3500, count: 1 }] });
    expect(per.groupBy).toBe('period');
    expect(per.buckets[0].key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('fetchSummary 调 GET /api/ai/ledger/summary?groupBy=period&tzOffsetMin=480', async () => {
    responder = () => ({ statusCode: 200, data: { code: 0, data: { groupBy: 'period', totalCents: 0, count: 0, buckets: [] } } });
    const out = await fetchSummary({ fromMs: 1_796_535_871_000, toMs: 1_796_622_271_000, groupBy: 'period', tzOffsetMin: 480 });
    expect(lastReq!.url).toContain('/api/ai/ledger/summary?');
    expect(lastReq!.url).toContain('groupBy=period');
    expect(lastReq!.url).toContain('tzOffsetMin=480');
    expect(out.buckets).toEqual([]); // 空桶降级，不崩
  });
});
