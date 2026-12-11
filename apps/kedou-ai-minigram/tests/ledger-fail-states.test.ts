/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-fail-states.test.ts
// UI 原型对齐 · **卡1（失败与降级反馈口径）** 的用例（rd-engineer，2026-12-11）
//
// 覆盖 R29 / R30 / R33 三态分流 + R27 的提交侧拦截：
//   R30 网络失败 ≠ 没听清（原型 `:955` 逐字：「把网络问题说成"环境吵"，用户会一遍遍重说」）
//   R29 没听清整页：要回显「上次识别到」+ 说清「不会记成 0 元」
//   R33 语音不可用整页（两个入口：`voiceState==='off'` / asr 失败原因 `unconfigured`）
//
// 断言口径：jest 里没有 WXML 渲染，故只断言 **驱动视图的 data 字段**（failOpen/failKind/
// failHeard/failNoAmount/unavailableOpen）与页面级兜底 tip —— 文案对不对得上原型由真机走查兜。
//
// ⚠️ `export {}` 不能删：本文件与 `ledger-confirm-boundary.test.ts` 都有顶层 `capturedPage`，
//    TS 把无 import/export 的 .ts 当全局脚本 ⇒ TS2451 重名冲突。加一行变模块即可。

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
  startAsr: jest.fn(async () => {}),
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

function makePage(): any {
  const page: any = { ...capturedPage };
  page.data = JSON.parse(JSON.stringify(capturedPage.data));
  page.setData = (patch: any) => Object.assign(page.data, patch);
  return page;
}

const OK_ENTRY = {
  direction: 'expense',
  amountCents: 3500,
  categoryCode: 'food',
  occurredAtMs: 1765440000000,
  dateRaw: '今天',
  dateFromFallback: false,
  note: '',
};

beforeEach(() => {
  jest.resetModules();
  capturedPage = null;
  (global as any).Page = (cfg: any) => { capturedPage = cfg; };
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

// ═══════════════════════════════════════════════════════════════
// R30 · 网络失败与「没听清」必须分流
// ═══════════════════════════════════════════════════════════════
describe('卡1 · R30 网络失败不与「没听清」共用一句', () => {
  it('识别阶段 code=-1 → offline 整页态，文案点名「网络断了」，不说「没听清」', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockRejectedValue({ code: -1, message: 'request:fail' });
    const page = makePage();

    await page.recognizeText('午饭三十五');

    expect(page.data.failOpen).toBe(true);
    expect(page.data.failKind).toBe('offline');
    expect(String(page.data.tip)).toMatch(/网络断了/);
    expect(String(page.data.tip)).not.toMatch(/没听清|没识别出/);
    expect(page.data.recognizing).toBe(false);
    expect(page.data.panel).toBe('none');
  });

  it('提交阶段 code=-1 → 同一句网络文案（不落进「这句没记上」笼统分支）', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockResolvedValue({
      draft: { intent: 'record', entries: [OK_ENTRY] }, warnings: [],
    });
    jest.spyOn(ledger, 'submitSingle').mockRejectedValue({ code: -1, message: 'request:fail' });
    const page = makePage();
    await page.recognizeText('午饭三十五');

    await page.confirmSingle();

    expect(String(page.data.tip)).toMatch(/网络断了/);
    expect((global as any).wx.navigateTo).not.toHaveBeenCalled();
  });

  it('识别阶段 4010 → 仍是登录过期文案，不被网络分支吞掉', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockRejectedValue({ code: 4010, message: 'expired' });
    const page = makePage();

    await page.recognizeText('午饭三十五');

    expect(String(page.data.tip)).toMatch(/登录已过期/);
    expect(page.data.failOpen).toBe(false); // 登录问题不走「没听清」整页
  });
});

// ═══════════════════════════════════════════════════════════════
// R29 · 没听清整页：回显「上次识别到」+ 「不会记成 0 元」
// ═══════════════════════════════════════════════════════════════
describe('卡1 · R29 没听清整页态', () => {
  it('解析出 0 笔可记账 → unclear 整页，且带原话（用户能核对听错在哪）', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockResolvedValue({
      draft: { intent: 'record', entries: [] }, warnings: [],
    });
    const page = makePage();

    await page.recognizeText('嗯……那个');

    expect(page.data.failOpen).toBe(true);
    expect(page.data.failKind).toBe('unclear');
    expect(page.data.failHeard).toBe('嗯……那个');
    expect(page.data.drawerOpen).toBe(false); // 不出空抽屉
  });

  it('有一笔但没解析出金额 → failNoAmount=1（「不会记成 0 元」的显示依据）', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockResolvedValue({
      draft: {
        intent: 'record',
        entries: [{ ...OK_ENTRY, amountCents: null }],
      },
      warnings: [],
    });
    const page = makePage();

    await page.recognizeText('嗯那个花了点钱');

    expect(page.data.failOpen).toBe(true);
    expect(page.data.failNoAmount).toBe(1);
    expect(page.data.failHeard).toBe('嗯那个花了点钱');
  });

  it('失败页「重说」→ 关整页态，不代按录音、不新增页面栈', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockRejectedValue({ code: -1 });
    const page = makePage();
    await page.recognizeText('午饭三十五');

    page.failRetry();

    expect(page.data.failOpen).toBe(false);
    expect(String(page.data.tip)).toMatch(/按住/);
    expect((global as any).wx.navigateTo).not.toHaveBeenCalled();
  });

  // D5（2026-12-11 复核）：原名后缀「（不跳页）」与断言（navigateTo 到手输页）矛盾，已改。
  it('失败页「手动记」→ 关整页态并 navigateTo 到手输独立页', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'normalizeText').mockRejectedValue({ code: -1 });
    const page = makePage();
    await page.recognizeText('午饭三十五');

    page.failManual();
    await new Promise((r) => setTimeout(r, 0));

    expect(page.data.failOpen).toBe(false);
    // R26 起「手动记」是**五字段表单**；Q6（2026-12-11）起它在**独立页**里
    // ⇒ 出口从「切 mode」改成 navigateTo 到手输页（表单状态归手输页自己管）
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({ url: '/packageLedger/pages/ledger/manual/manual' });
  });
});

// ═══════════════════════════════════════════════════════════════
// R33 · 语音不可用整页降级（两个入口都要能到）
// ═══════════════════════════════════════════════════════════════
describe('卡1 · R33 语音不可用整页', () => {
  it('voiceState=off 时按住 → 开整页态，不再只弹一句 toast', async () => {
    const page = makePage();
    page.setData({ voiceState: 'off' });

    await page.onVoiceStart({ touches: [{ clientY: 100 }] });

    expect(page.data.unavailableOpen).toBe(true);
    expect((global as any).wx.showToast).not.toHaveBeenCalled();
  });

  it('asr 失败原因 unconfigured → 整页态（这条是当前真正可达的入口）', async () => {
    const asr = require('../services/asr');
    (asr.releaseAsr as jest.Mock).mockResolvedValue(null);
    (asr.getLastAsrFailure as jest.Mock).mockReturnValue('unconfigured');
    (asr.getAsrState as jest.Mock).mockReturnValue({ phase: 'recording', seconds: 1, autoStopped: false });
    const page = makePage();

    await page.onVoiceEnd();

    expect(page.data.unavailableOpen).toBe(true);
    expect(String(page.data.tip)).toMatch(/语音暂时用不了/);
  });

  it('「先手动记」→ 关整页态落到手输表单', async () => {
    const page = makePage();
    page.setData({ unavailableOpen: true });

    page.unavailableManual();
    await new Promise((r) => setTimeout(r, 0));

    expect(page.data.unavailableOpen).toBe(false);
    // Q6：手输是独立页
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({ url: '/packageLedger/pages/ledger/manual/manual' });
  });

  it('整页态打开时 FAB 必须让位（failOpen / unavailableOpen 都会挡 FAB）', async () => {
    const page = makePage();
    // FAB 的显隐由 WXML 表达式决定，这里断言「两个开关默认为 false」——
    // 真机侧验的是「整页态下点不到 FAB」，属真机清单第 3 条。
    expect(page.data.failOpen).toBe(false);
    expect(page.data.unavailableOpen).toBe(false);
  });
});
