/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-confirm-boundary.test.ts
// UI 原型对齐 · 卡1–卡3 的**边界**用例（rd-engineer，2026-12-11）
//
// 为什么单开一个文件而不塞进 ledger-agent*.test.ts：
//   那两个文件验的是 **R1 agent 链路**（超时/降级/互斥/文案族），口径是「agent 取数」；
//   本文件验的是 **确认卡的可提交边界与信息补齐**（R14/R15/R16/R17/R18/R27），
//   两者改因不同、回滚边界不同，混在一起会让「改确认卡」误跑 agent 用例。
//
// 覆盖的**不可逆风险点**（卡3 施工图点名「不能拆开做」的那一组）：
//   R16 单独做 ⇒ 日期未定变成「提交不了且无法修复」。故本文件同时断言：
//     ① 日期未定 → 不提交（R16）
//     ② 点日期候选 → 能提交（R15 的解锁路径存在）
//   两条必须同时为真，缺一条就是死路。
//
// ⚠️ 页面目录有 776B 模板 `index.js` 占位，jest 默认 js 优先 ⇒ require 必须写全 `.ts`。
//
// ⚠️ `export {}` 不能删：本文件与 `ledger-fail-states.test.ts` 都有顶层 `capturedPage`，
//    TS 默认把无 import/export 的 .ts 当**全局脚本**（同一全局作用域）⇒ TS2451 重名冲突。
//    加一行 `export {}` 把文件变成模块，变量各自模块作用域，互不干扰。

export {};

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => 'tk',
  isLoggedOut: () => false,
  ERR_NOT_LOGGED_IN: 'NOT_LOGGED_IN',
}));

jest.mock('../services/asr', () => ({
  startAsr: jest.fn(),
  releaseAsr: jest.fn(async () => null),
  cancelAsr: jest.fn(),
  onAsrState: jest.fn(() => () => {}),
  getAsrState: jest.fn(() => ({ phase: 'idle', seconds: 0, autoStopped: false })),
  getLastAsrFailure: jest.fn(() => null),
  onAsrAutoResult: jest.fn(() => () => {}),
}));

jest.mock('../services/agent-stream', () => ({
  createAgentApi: () => ({ agentId: 'ledger', stream: () => {} }),
}));

let capturedPage: any = null;

/** 页面实例：拷一份 data + 把 setData 换成「浅合并到 data」（与既有页面用例同款） */
function makePage(): any {
  const page: any = { ...capturedPage };
  page.data = JSON.parse(JSON.stringify(capturedPage.data));
  page.setData = (patch: any) => Object.assign(page.data, patch);
  return page;
}

/** 一笔日期未定的账（后端 month/fallback 档的真实形状：occurredAtMs=null） */
const NO_DATE_ENTRY = {
  direction: 'expense',
  amountCents: 3500,
  categoryCode: 'food',
  occurredAtMs: null,
  dateRaw: '',
  dateFromFallback: true,
  note: '午饭',
};

/** 一笔日期只到「月」的账（U13-1：dateRaw='11月晚上' / occurredAtMs=null） */
const MONTH_ENTRY = {
  direction: 'expense',
  amountCents: 20000,
  categoryCode: 'home',
  occurredAtMs: null,
  dateRaw: '11月晚上',
  dateFromFallback: false,
  note: '',
};

beforeEach(() => {
  jest.resetModules();
  capturedPage = null;
  (global as any).Page = (cfg: any) => { capturedPage = cfg; };
  // 页面里会调到的 wx API：只给形状，不实现行为
  (global as any).wx = {
    showToast: jest.fn(),
    showModal: jest.fn(),
    navigateTo: jest.fn(),
    hideLoading: jest.fn(),
    showLoading: jest.fn(),
  };
  require('../packageLedger/pages/ledger/index/index.ts');
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  delete (global as any).Page;
  delete (global as any).wx;
});

/** 走一次真实出卡流程（normalizeText 用桩，其余走真身） */
async function openDrawerWith(entry: any): Promise<any> {
  const ledger = require('../services/ledger');
  jest.spyOn(ledger, 'normalizeText').mockResolvedValue({
    draft: { intent: 'record', entries: [entry] },
    warnings: [],
  });
  const page = makePage();
  await page.recognizeText('午饭三十五');
  return page;
}

// ═══════════════════════════════════════════════════════════════
// R16 + R15 · 可提交边界（必须同时为真，否则就是死路）
// ═══════════════════════════════════════════════════════════════
describe('卡3 · R16 日期未定不许落库 / R15 选完日期即可落库', () => {
  it('R16 日期未定 → canSubmit=false，主按钮路径不提交、不跳转，并说清差什么', async () => {
    const ledger = require('../services/ledger');
    const submit = jest.spyOn(ledger, 'submitSingle').mockResolvedValue({ id: '1', idempotentHit: false });
    const page = await openDrawerWith(NO_DATE_ENTRY);

    expect(page.data.drawerOpen).toBe(true);
    expect(page.data.canSubmit).toBe(false); // 置灰

    await page.confirmSingle();
    expect(submit).not.toHaveBeenCalled();          // 不落库
    expect((global as any).wx.navigateTo).not.toHaveBeenCalled(); // 不跳转
    expect(String(page.data.tip)).toMatch(/先选一天/); // 说清差什么，不是笼统「这句没记上」
  });

  it('R15 点「今天」→ occurredAtMs 落到当天 0 点量级，canSubmit 转 true，可提交', async () => {
    const ledger = require('../services/ledger');
    const submit = jest.spyOn(ledger, 'submitSingle').mockResolvedValue({ id: '1', idempotentHit: false });
    const page = await openDrawerWith(NO_DATE_ENTRY);
    expect(page.data.canSubmit).toBe(false);

    page.pickDate({ currentTarget: { dataset: { i: 0, offset: 0 } } });

    const ms = Number(page.data.entries[0].occurredAtMs);
    expect(ms).toBeGreaterThan(1e12);   // 毫秒量级（buildCreateEntryDto 的硬要求）
    expect(ms).toBeLessThan(4.1e12);
    expect(page.data.entries[0].dateState).toBe('day');
    expect(page.data.canSubmit).toBe(true);

    await page.confirmSingle();
    expect(submit).toHaveBeenCalledTimes(1);
    // 提交的是「点选那天的 0 点」，不是「现在」
    // 注：spyOn + mockResolvedValue 后 mock.calls 的元素会被推成 unknown，
    // 故此处显式收窄成 DTO 形状（不改断言强度，只补类型）。
    const dto = submit.mock.calls[0][0] as { occurredAtMs: number };
    expect(dto.occurredAtMs).toBe(ms);
  });

  it('R15 fallback 档日期行文案 =「未识别，点这里选」，不许编一个日期糊上去', async () => {
    const page = await openDrawerWith(NO_DATE_ENTRY);
    expect(page.data.entries[0].dateText).toBe('未识别，点这里选');
  });

  it('R15 month 档日期行文案 =「11月 · 哪天？」，且仍不可提交', async () => {
    const page = await openDrawerWith(MONTH_ENTRY);
    expect(page.data.entries[0].dateText).toBe('11月 · 哪天？');
    expect(page.data.canSubmit).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
// R27 · 金额 0 / 空 不静默忽略
// ═══════════════════════════════════════════════════════════════
describe('卡1 · R27 金额校验', () => {
  it('填 0 → amountCents 置 null（不是 0）+ 描红 + 不可提交', async () => {
    const ledger = require('../services/ledger');
    const submit = jest.spyOn(ledger, 'submitSingle').mockResolvedValue({ id: '1', idempotentHit: false });
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now() });
    expect(page.data.canSubmit).toBe(true);

    page.editAmount({ currentTarget: { dataset: { i: 0 } }, detail: { value: '0' } });

    expect(page.data.entries[0].amountCents).toBeNull(); // 0 元账不允许存在
    expect(page.data.entries[0].amountErr).toBe(true);
    expect(page.data.canSubmit).toBe(false);

    await page.confirmSingle();
    expect(submit).not.toHaveBeenCalled();
    expect(String(page.data.tip)).toMatch(/金额要大于 0/);
  });

  it('清空输入框 → 不回填 0.00（不跟用户抢输入），且不可提交', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now() });
    page.editAmount({ currentTarget: { dataset: { i: 0 } }, detail: { value: '' } });
    expect(page.data.entries[0].amountInput).toBe('');
    expect(page.data.entries[0].amountCents).toBeNull();
    expect(page.data.canSubmit).toBe(false);
  });

  it('填回合法值 → 错误态消失、可提交（可自救，不是死路）', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now() });
    page.editAmount({ currentTarget: { dataset: { i: 0 } }, detail: { value: '0' } });
    page.editAmount({ currentTarget: { dataset: { i: 0 } }, detail: { value: '35' } });
    expect(page.data.entries[0].amountErr).toBe(false);
    expect(page.data.entries[0].amountCents).toBe(3500);
    expect(page.data.canSubmit).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════
// R14 / R18 · 信息补齐
// ═══════════════════════════════════════════════════════════════
describe('卡2 · R14 原话回显 / R18 备注', () => {
  it('R14 抽屉带原话（rawText 就是用户原话，不做加工）', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now() });
    expect(page.data.rawText).toBe('午饭三十五');
  });

  it('R18 备注可改，且按 30 字截断（与后端 note 上限同值）', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now() });
    page.editNote({ currentTarget: { dataset: { i: 0 } }, detail: { value: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五' } });
    expect(page.data.entries[0].noteText).toHaveLength(30);
    expect(page.data.entries[0].note).toHaveLength(30);
  });
});

// ═══════════════════════════════════════════════════════════════
// R22 / R24 / R25 · 分类语义提示与多笔形态字段
// ═══════════════════════════════════════════════════════════════
describe('卡2 · R22 分类语义提示 / R24 合计', () => {
  it('R22 分类没听出（other）→ categoryUnknown=true，且中文名不空', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now(), categoryCode: 'other' });
    expect(page.data.entries[0].categoryUnknown).toBe(true);
    expect(page.data.entries[0].categoryLabel).toBe('其他');
  });

  it('R22 分类缺省（后端没抽到）→ 兜到 other 的展示口径，不显示空 tag', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now(), categoryCode: undefined });
    expect(page.data.entries[0].categoryUnknown).toBe(true);
    expect(page.data.entries[0].categoryLabel).toBe('其他');
  });

  it('R22 用户点过分类 → 提示消失（点 other 也算他的选择）', async () => {
    const page = await openDrawerWith({ ...NO_DATE_ENTRY, occurredAtMs: Date.now(), categoryCode: 'other' });
    page.pickCategory({ currentTarget: { dataset: { i: 0, code: 'food' } } });
    expect(page.data.entries[0].categoryUnknown).toBe(false);
    expect(page.data.entries[0].categoryLabel).toBe('餐饮');
  });

  it('R24 多笔合计 = 各笔之和（单笔时为空，金额在主角位）', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockResolvedValue({
      draft: {
        intent: 'record',
        entries: [
          { ...NO_DATE_ENTRY, occurredAtMs: Date.now(), amountCents: 3500 },
          { ...NO_DATE_ENTRY, occurredAtMs: Date.now(), amountCents: 2000 },
        ],
      },
      warnings: [],
    });
    const page = makePage();
    await page.recognizeText('午饭三十五，打车二十');
    expect(page.data.multiTotalYuan).toBe('55.00');
  });
});

// ═══════════════════════════════════════════════════════════════
// R17 · 超 5 笔丢弃告知（服务层旁路，不改 agentJson 契约）
// ═══════════════════════════════════════════════════════════════
describe('卡1 · R17 超 5 笔不再静默丢', () => {
  it('6 段 → 丢弃数 = 1，且 agentJson 里仍只有 5 笔（契约未变）', () => {
    const ledger = require('../services/ledger');
    const json: any = ledger.textToAgentJson('早饭十块，午饭二十，打车八块，奶茶十五，水果六块，停车五块');
    expect(Array.isArray(json.entries)).toBe(true);
    expect(json.entries.length).toBeLessThanOrEqual(5); // agentJson 形状没变
    expect(ledger.getLastRuleDropCount()).toBe(1);      // 但丢弃数可被页面读到
  });

  it('5 段以内 → 丢弃数 = 0（不虚报）', () => {
    const ledger = require('../services/ledger');
    ledger.textToAgentJson('早饭十块，午饭二十');
    expect(ledger.getLastRuleDropCount()).toBe(0);
  });
});
