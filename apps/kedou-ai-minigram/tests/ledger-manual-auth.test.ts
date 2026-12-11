/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-manual-auth.test.ts
// UI 原型对齐 · **卡6（手输表单 + 权限分流）** 的用例（rd-engineer，2026-12-11）
//
// 覆盖 R26 / R31 / R32：
//   R26 手输五字段结构化表单（金额/备注/类型/分类/时间）→ 直接提交，契约不变
//   R31 麦克风权限三因分流（denied / system / ok）
//   R32 隐私授权出口（不同意 → 先手动记）
//
// ⚠️ `export {}` 不能删（TS 把无 import/export 的 .ts 当全局脚本 ⇒ TS2451）。

import * as fs from 'fs';
import * as path from 'path';

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => 'tk',
  isLoggedOut: () => false,
  ERR_NOT_LOGGED_IN: 'NOT_LOGGED_IN',
}));

jest.mock('../services/asr', () => ({
  startAsr: jest.fn(async () => false),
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

const APP = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');

let capturedPage: any = null;

function makePage(): any {
  const page: any = { ...capturedPage };
  page.data = JSON.parse(JSON.stringify(capturedPage.data));
  page.setData = (patch: any) => Object.assign(page.data, patch);
  return page;
}

/**
 * Q6（2026-12-11）：手输从「账本首页的同页 mode」改成**独立页**
 * `packageLedger/pages/ledger/manual/manual`。
 * R26 的 9 条表单用例因此**改指向手输页**（不是删掉）—— 覆盖的仍是同一套行为：
 * 五字段校验、30 字截断、切类型换 chips、时间快选落库值、提交走同一契约、非法金额不落库。
 */
function makeManualPage(): any {
  capturedPage = null;
  require('../packageLedger/pages/ledger/manual/manual.ts');
  const page: any = { ...capturedPage };
  page.data = JSON.parse(JSON.stringify(capturedPage.data));
  page.setData = (patch: any) => Object.assign(page.data, patch);
  return page;
}

beforeEach(() => {
  jest.resetModules();
  capturedPage = null;
  (global as any).Page = (cfg: any) => { capturedPage = cfg; };
  (global as any).wx = {
    showToast: jest.fn(),
    showModal: jest.fn(),
    navigateTo: jest.fn(),
    navigateBack: jest.fn(),
    openSetting: jest.fn(),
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
// R26 · 手输五字段结构化表单
// ═══════════════════════════════════════════════════════════════
describe('卡6 · R26 手输表单', () => {
  it('进手输页：默认今天、默认支出、金额空且不可提交', async () => {
    const page = makeManualPage();
    page.onLoad();
    await new Promise((r) => setTimeout(r, 0));
    expect(page.data.form.dateText).toBe('今天');
    expect(page.data.form.direction).toBe('expense');
    expect(page.data.form.amountInput).toBe('');
    expect(page.data.formCanSubmit).toBe(false);
  });

  it('分类预选第一个（表单不该有「分类未选」的死状态）', async () => {
    const page = makeManualPage();
    page.onLoad();
    await new Promise((r) => setTimeout(r, 0));
    expect(page.data.form.categoryCode).toBe(page.data.chips[0].code);
  });

  it('金额 0 / 空 → 描红 + 不可提交；填回合法值 → 可提交', () => {
    const page = makeManualPage();
    page.formAmount({ detail: { value: '0' } });
    expect(page.data.form.amountCents).toBeNull();
    expect(page.data.form.amountErr).toBe(true);
    expect(page.data.formCanSubmit).toBe(false);

    page.formAmount({ detail: { value: '' } });
    expect(page.data.form.amountInput).toBe('');
    expect(page.data.formCanSubmit).toBe(false);

    page.formAmount({ detail: { value: '35' } });
    expect(page.data.form.amountCents).toBe(3500);
    expect(page.data.form.amountErr).toBe(false);
    expect(page.data.formCanSubmit).toBe(true);
  });

  it('备注按 30 字截断', () => {
    const page = makeManualPage();
    page.formNote({ detail: { value: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五' } });
    expect(page.data.form.noteText).toHaveLength(30);
  });

  it('切类型会换 chips 并清掉已选分类', async () => {
    const page = makeManualPage();
    page.onLoad();
    await new Promise((r) => setTimeout(r, 0));
    page.formDirection({ currentTarget: { dataset: { d: 'income' } } });
    expect(page.data.form.direction).toBe('income');
    await new Promise((r) => setTimeout(r, 0));
    expect(page.data.chips.every((c: any) => c.code !== undefined)).toBe(true);
    expect(page.data.form.categoryCode).toBeTruthy();
  });

  it('R28 时间快选：选「昨天」→ dateText=昨天，落库值是昨天 0 点', async () => {
    const ledger = require('../services/ledger');
    const submit = jest.spyOn(ledger, 'submitSingle').mockResolvedValue({ id: '1', idempotentHit: false });
    const page = makeManualPage();
    page.onLoad();
    await new Promise((r) => setTimeout(r, 0));
    page.formAmount({ detail: { value: '35' } });
    page.formDate({ currentTarget: { dataset: { offset: 1 } } });
    expect(page.data.form.dateText).toBe('昨天');

    await page.manualSubmit();

    const dto = submit.mock.calls[0][0] as { occurredAtMs: number; amountCents: number; direction: string };
    const dayMs = 86400000;
    const nowLocalDay = Math.floor((Date.now() + 480 * 60000) / dayMs);
    const pickedLocalDay = Math.floor((dto.occurredAtMs + 480 * 60000) / dayMs);
    expect(nowLocalDay - pickedLocalDay).toBe(1);   // 昨天
    expect(dto.amountCents).toBe(3500);
    expect(dto.direction).toBe('expense');
  });

  it('提交成功 → navigateBack 回账本首页（Q6：真页面返回，不再切 mode）', async () => {
    const ledger = require('../services/ledger');
    jest.spyOn(ledger, 'submitSingle').mockResolvedValue({ id: '1', idempotentHit: false });
    const page = makeManualPage();
    page.onLoad();
    await new Promise((r) => setTimeout(r, 0));
    page.formAmount({ detail: { value: '35' } });

    await page.manualSubmit();

    // Q6：手输页自己 pop 回上一层；账本首页 onShow 会重拉账本 ⇒ 新账立刻可见
    expect((global as any).wx.navigateBack).toHaveBeenCalledWith({ delta: 1 });
    expect((global as any).wx.navigateTo).not.toHaveBeenCalled(); // 不再往栈上叠页
    expect((global as any).wx.showToast).toHaveBeenCalled();
  });

  it('金额不合法时点「记上了」→ 不落库、给红字', async () => {
    const ledger = require('../services/ledger');
    const submit = jest.spyOn(ledger, 'submitSingle').mockResolvedValue({ id: '1', idempotentHit: false });
    const page = makeManualPage();
    page.onLoad();
    await new Promise((r) => setTimeout(r, 0));

    await page.manualSubmit();

    expect(submit).not.toHaveBeenCalled();
    expect(String(page.data.tip)).toMatch(/金额要大于 0/);
  });

  it('结构：手输页表单五字段都在，且没有走「识别」出卡那条路（Q6 起读 manual.wxml）', () => {
    const manual = read('packageLedger/pages/ledger/manual/manual.wxml');
    expect(manual).toMatch(/bindinput="formAmount"/);      // 金额
    expect(manual).toMatch(/bindinput="formNote"/);        // 备注
    expect(manual).toMatch(/bindtap="formDirection"/);     // 类型
    expect(manual).toMatch(/bindtap="formCategory"/);      // 分类
    expect(manual).toMatch(/bindtap="toggleFormDate"/);    // 时间
    expect(manual).toMatch(/bindtap="manualSubmit"/);      // 记上了
    expect(manual).not.toMatch(/bindtap="recognize"/);     // 不再是「一句话→识别」
  });
});

// ═══════════════════════════════════════════════════════════════
// R31 · 麦克风权限三因分流
// ═══════════════════════════════════════════════════════════════
describe('卡6 · R31 权限三因分流', () => {
  async function pressWithFailure(failure: string) {
    const asr = require('../services/asr');
    (asr.getLastAsrFailure as jest.Mock).mockReturnValue(failure);
    const page = makePage();
    await page.onVoiceStart({ touches: [{ clientY: 100 }] });
    return page;
  }

  it('auth-denied（用户拒过）→ 整页「麦克风没打开」', async () => {
    const page = await pressWithFailure('auth-denied');
    expect(page.data.authOpen).toBe(true);
    expect(page.data.authKind).toBe('denied');
  });

  it('auth-system（微信没有系统权限）→ 整页「微信没有麦克风权限」', async () => {
    const page = await pressWithFailure('auth-system');
    expect(page.data.authOpen).toBe(true);
    expect(page.data.authKind).toBe('system');
  });

  it('「去设置打开麦克风」→ openSetting 回来已授权则切「麦克风已打开」', async () => {
    const page = await pressWithFailure('auth-denied');
    (global as any).wx.openSetting.mockImplementation(({ success }: any) => {
      success({ authSetting: { 'scope.record': true } });
    });

    page.authGoSetting();

    expect(page.data.authKind).toBe('ok');
  });

  it('设置里没打开 → 仍是 denied 并提示', async () => {
    const page = await pressWithFailure('auth-denied');
    (global as any).wx.openSetting.mockImplementation(({ success }: any) => {
      success({ authSetting: { 'scope.record': false } });
    });

    page.authGoSetting();

    expect(page.data.authKind).toBe('denied');
    expect((global as any).wx.showToast).toHaveBeenCalled();
  });

  it('「先手动记」→ 关整页进手输页（不让权限把记账堵死）', async () => {
    const page = await pressWithFailure('auth-system');
    page.authManual();
    expect(page.data.authOpen).toBe(false);
    // Q6：手输是独立页 ⇒ 出口是 navigateTo，不是切 mode
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({ url: '/packageLedger/pages/ledger/manual/manual' });
  });

  it('结构：三态文案与恢复路径都在，且是同页全屏态', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).toMatch(/再按也不会弹窗了/);
    expect(wxml).toMatch(/微信没有麦克风权限/);
    expect(wxml).toMatch(/麦克风已打开/);
    expect(wxml).toMatch(/去设置打开麦克风/);
    expect(wxml).toMatch(/wx:if="\{\{authOpen\}\}" class="fail-screen"/);
  });
});

// ═══════════════════════════════════════════════════════════════
// R32 · 隐私授权出口
// ═══════════════════════════════════════════════════════════════
describe('卡6 · R32 隐私授权出口', () => {
  it('privacy（平台弹窗被拒）→ 整页给两个出口', async () => {
    const asr = require('../services/asr');
    (asr.getLastAsrFailure as jest.Mock).mockReturnValue('privacy');
    const page = makePage();
    await page.onVoiceStart({ touches: [{ clientY: 100 }] });

    expect(page.data.privacyOpen).toBe(true);
  });

  it('「不同意，先手动记」→ 进手输（不是死路）', async () => {
    const asr = require('../services/asr');
    (asr.getLastAsrFailure as jest.Mock).mockReturnValue('privacy');
    const page = makePage();
    await page.onVoiceStart({ touches: [{ clientY: 100 }] });

    page.privacyManual();

    expect(page.data.privacyOpen).toBe(false);
    // Q6：手输是独立页 ⇒ 出口是 navigateTo
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({ url: '/packageLedger/pages/ledger/manual/manual' });
  });

  it('录音态有可点的「隐私」入口（原型 `:592`）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).toMatch(/catchtap="openPrivacyDoc">隐私/);
    expect(wxml).toMatch(/不同意，先手动记/);
    expect(wxml).toMatch(/同意并继续/);
  });

  it('保留平台弹窗口径：页面不自绘「同意两件事」清单', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).not.toMatch(/开始前，需要你同意两件事/);
  });
});
