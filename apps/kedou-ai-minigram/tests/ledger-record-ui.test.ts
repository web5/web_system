/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-record-ui.test.ts
// UI 原型对齐 · **卡4（录音与识别形态）** 的用例（rd-engineer，2026-12-11）
//
// 覆盖 R11 / R12 / R13；**R10 不在本文件**（横向弧带手势本批暂缓，方向与阈值一行未动）。
//
// 两类断言：
//   ① **行为**（R12）：打断态是页面 data 字段，能直接驱动断言；
//   ② **结构**（R11/R13）：本包无 wxml 渲染测试（既有 L6 口径），只能 fs 读源码核对
//      关键 class / 逐字文案 / 「没有 navigateTo」—— 与 `tests/ledger/ledger-wiring.test.ts` 同款做法。
//
// ⚠️ `export {}` 不能删：本文件与另外两个页面测试都有顶层同名变量，
//    TS 把无 import/export 的 .ts 当全局脚本 ⇒ TS2451 重名冲突。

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

const APP = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');

/** 剥 wxml 注释：注释里的字**不渲染**，不剥就是假守护（注释写一句 U+2715 就能骗过字符锁）。 */
const stripWxmlComments = (src: string): string => src.replace(/<!--[\s\S]*?-->/g, '');
const readWxmlLive = (rel: string): string => stripWxmlComments(read(rel));

let capturedPage: any = null;

function makePage(): any {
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
// R12 · 被打断（来电 / 切后台）不再静默收起
// ═══════════════════════════════════════════════════════════════
describe('卡4 · R12 被打断态', () => {
  it('录音中触摸被系统收走 → 面板不关，盖「被打断了」态', () => {
    const asr = require('../services/asr');
    (asr.getAsrState as jest.Mock).mockReturnValue({ phase: 'recording', seconds: 3, autoStopped: false });
    const page = makePage();
    page.setData({ panel: 's2' });

    page.onVoiceCancel();

    expect(asr.cancelAsr).toHaveBeenCalled();
    expect(page.data.panel).toBe('s2');          // 面板留着，用户能看见发生了什么
    expect(page.data.asrInterrupted).toBe(true);
    expect(page.data.asrArc).toBe('mid');    // B1：打断后手势态回中性（原 asrCancelling=false）
  });

  it('「× 取消」是用户显式取消 → 静默收起，不说「被打断了」', () => {
    const asr = require('../services/asr');
    (asr.getAsrState as jest.Mock).mockReturnValue({ phase: 'recording', seconds: 3, autoStopped: false });
    const page = makePage();
    page.setData({ panel: 's2' });

    page.onVoiceAbort();

    expect(page.data.panel).toBe('none');
    expect(page.data.asrInterrupted).toBe(false);
    expect((global as any).wx.showToast).toHaveBeenCalled();
  });

  it('录音中被切后台（onHide）→ 回前台时仍是「被打断了」态，不静默丢', () => {
    const page = makePage();
    page.setData({ panel: 's2' });

    page.onHide();

    expect(page.data.panel).toBe('s2');
    expect(page.data.asrInterrupted).toBe(true);
  });

  it('提交成功后 navigateTo 触发的 onHide 不算打断（panel 不是 s2）', () => {
    const page = makePage();
    page.setData({ panel: 'none' });

    page.onHide();

    expect(page.data.asrInterrupted).toBe(false);
    expect(page.data.panel).toBe('none');
  });

  it('被打断态「重说」→ 收面板、提示按住，不代按录音', () => {
    const page = makePage();
    page.setData({ panel: 's2', asrInterrupted: true });

    page.interruptRetry();

    expect(page.data.panel).toBe('none');
    expect(page.data.asrInterrupted).toBe(false);
    expect(String(page.data.tip)).toMatch(/按住/);
  });

  // D5（2026-12-11 复核）：原标题写「落到手输表单」，但 Q6 起手输是独立页 ⇒ 断言的是 navigateTo。
  // 标题与断言必须说同一件事，否则后人按标题改断言就会把 Q6 回退。
  it('被打断态「手动记」→ 收面板、navigateTo 到手输独立页', async () => {
    const page = makePage();
    page.setData({ panel: 's2', asrInterrupted: true });

    page.interruptManual();
    await new Promise((r) => setTimeout(r, 0));

    expect(page.data.panel).toBe('none');
    expect(page.data.asrInterrupted).toBe(false);
    // Q6（2026-12-11）：手输是**独立页**，出口是 navigateTo（不是 setData 切 mode）
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({ url: '/packageLedger/pages/ledger/manual/manual' });
  });

  it('重新按住说 → 打断态复位（不会被上一次的覆盖层挡住）', async () => {
    const page = makePage();
    page.setData({ panel: 'none', asrInterrupted: true, voiceState: 'on' });

    await page.onVoiceStart({ touches: [{ clientY: 100 }] });

    expect(page.data.asrInterrupted).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
// R11 · 深色下半屏 50% 面板（结构断言：源码级）
// ═══════════════════════════════════════════════════════════════
describe('卡4 · R11 录音面板形态', () => {
  const wxml = () => read('packageLedger/pages/ledger/index/index.wxml');
  const wxss = () => read('packageLedger/pages/ledger/index/index.wxss');

  it('两层结构在：.rec-dim（只压暗）与 .rec-stage（自带实色底）分开', () => {
    expect(wxml()).toMatch(/class="rec-dim"/);
    expect(wxml()).toMatch(/class="rec-stage"/);
    // 压暗层不画内容 ⇒ 不能给它实色底（否则面板对比度会随屏高/底下内容漂移）
    const dimRule = wxss().match(/\.rec-dim\s*\{[^}]*\}/);
    expect(dimRule).not.toBeNull();
    expect(dimRule![0]).toMatch(/rgba\(26,26,31,\.14\)/);
  });

  it('面板是深色 + 下半屏 50% + 圆角 20px 20px 0 0 + min-height 兜底', () => {
    const stage = wxss().match(/\.rec-stage\s*\{[^}]*\}/);
    expect(stage).not.toBeNull();
    const css = stage![0];
    expect(css).toMatch(/height:\s*50vh/);
    expect(css).toMatch(/min-height:\s*\d+px/);          // 短屏兜底必须有
    expect(css).toMatch(/rgba\(14,21,38,\.92\)/);
    expect(css).toMatch(/border-radius:\s*20px 20px 0 0/);
    expect(css).toMatch(/color:\s*#fff/);
    expect(css).toMatch(/overflow:\s*hidden/);            // 面板自己吃掉溢出，不把账本顶走
  });

  it('旧的白底浮层已清干净（不留死 CSS、不留旧节点）', () => {
    ['asr-mask', 'asr-sheet', 'asr-hd', 'asr-back', 'asr-max', 'asr-body', 'asr-title',
      'asr-sub', 'asr-sec', 'asr-op', 'asr-priv'].forEach((c) => {
      expect(wxml()).not.toMatch(new RegExp(`class="[^"]*\\b${c}\\b`));
      expect(wxss()).not.toMatch(new RegExp(`\\.${c}\\s*\\{`));
    });
  });

  it('面板内保留 60s 上限文案与「会上传识别」告知（不承诺删除）', () => {
    expect(wxml()).toMatch(/最长 60 秒，到点自动停/);
    expect(wxml()).toMatch(/这段录音会上传识别/);
    expect(wxml()).not.toMatch(/本地临时文件/);
    expect(wxml()).not.toMatch(/自动重传/);
  });
});

// ═══════════════════════════════════════════════════════════════
// R13 · 识别中整屏（结构断言：源码级）
// ═══════════════════════════════════════════════════════════════
describe('卡4 · R13 识别整屏态', () => {
  const wxml = () => read('packageLedger/pages/ledger/index/index.wxml');
  const wxss = () => read('packageLedger/pages/ledger/index/index.wxss');

  it('有导航条（「× 取消」+ 正在识别）+ 白色卡片 + 「先给你看一眼」说明', () => {
    expect(wxml()).toMatch(/class="s3-screen"/);
    expect(wxml()).toMatch(/class="s3-nav"/);
    expect(wxml()).toMatch(/正在识别/);
    expect(wxml()).toMatch(/正在把你说的话转成账/);
    expect(wxml()).toMatch(/通常 1–2 秒/);
    expect(wxml()).toMatch(/这一步不会把账直接记进去，识别完先给你看一眼。/);
  });

  it('整屏是**同页全屏态**：识别/录音不新增页面栈，仍由 panel 驱动', () => {
    expect(wxml()).toMatch(/wx:if="\{\{panel === 's3'\}\}"/);
    const ts = read('packageLedger/pages/ledger/index/index.ts');
    // navigateTo 共 2 处：① 条目流底部「查看全部账目 ›」→ list；② Q6 手输独立页 → manual。
    // ⚠️ Q6（2026-12-11）把「手输」从同页 mode 改成真页面，本文件因此从 1 改判为 2。
    //    **录音/识别（S2/S3）仍然 0 处 navigateTo** —— 「不新增页面栈」保的就是这两屏，
    //    下方两条断言就是这一点的守门：提交成功不跳页、识别整屏由 panel 驱动。
    const nav = ts.match(/wx\.navigateTo\(/g) || [];
    expect(nav).toHaveLength(2);
    expect(ts).toMatch(/wx\.navigateTo\(\{\s*url:\s*'\/packageLedger\/pages\/ledger\/list\/list'/);
    expect(ts).toMatch(/wx\.navigateTo\(\{\s*url:\s*'\/packageLedger\/pages\/ledger\/manual\/manual'/);
  });

  it('整屏盖住整页（position:fixed + inset:0），不是半屏', () => {
    const rule = wxss().match(/\.s3-screen\s*\{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule![0]).toMatch(/position:\s*fixed/);
    expect(rule![0]).toMatch(/inset:\s*0/);
  });
});

// ═══════════════════════════════════════════════════════════════
// 同页「取消 / 关闭」三入口字符一致 · 一律 U+00D7（A-1 的 A-2 / A-3）
// ═══════════════════════════════════════════════════════════════
//
// 2026-12-11 用户拍板：上一轮 A-1 只改了 S3「正在识别」屏的 `s3-back`（U+2715 → U+00D7）。
// 同页还有两颗同类入口没改 —— 它们与 s3-back 是**同一场景的多条退路**，字形必须一致：
//   P1 `rec-cancel`（录音面板顶部「取消」）：录音中/识别中都要「取消这一句」，同页同语义；
//   P2 `d-close`（确认抽屉右上角关闭）：**纯图标、无任何文字兜底** ⇒ 缺字形就是一块豆腐/空白，
//      用户看不出关闭入口在哪，风险比 P1 更高。
//
// 🔴 为什么必须补断言、不能只改字符：
//   A-1 段原有 3 条断言（文本含「取消」+ 字号 ≤32rpx + 命中区 ≥88rpx）对 U+2715 与 U+00D7
//   **都成立** ⇒ 把字符改回 U+2715 全绿，防线形同虚设。故两颗各补**双向字符锁**：
//     正向锁：可见文本必须含 U+00D7（d-close 更死：整段文本**恰好**是 U+00D7）；
//     负向锁：U+2715 / U+2716 / U+2717 一个都不许回来（部分 Android 中文 ROM 缺字形 ⇒ 豆腐块）。
//   同时保住既有的 handler 绑定，防止「改文案顺手把 handler 换掉/漏掉」。
describe('三入口字形统一 · `rec-cancel` / `d-close` 必须是 U+00D7', () => {
  /**
   * 取指定 class 的 `<text>` 的「开标签」与「可见文本」。
   * 先剥 wxml 注释 —— 注释里残留的 U+2715 不渲染，不剥会让负向锁假红/假绿。
   */
  function parts(cls: string): { open: string; inner: string } {
    const wxml = readWxmlLive('packageLedger/pages/ledger/index/index.wxml');
    const m = wxml.match(new RegExp(`<text[^>]*class="${cls}"[^>]*>([\\s\\S]*?)<\\/text>`));
    expect(m).not.toBeNull();
    const full = m![0];
    return { open: full.slice(0, full.indexOf('>') + 1), inner: m![1] };
  }

  it('P1 `rec-cancel`：可见文本含 U+00D7 + 「取消」，不含 U+2715/2716/2717，仍绑 onVoiceAbort', () => {
    const { open, inner } = parts('rec-cancel');
    // 正向锁：必须是乘号（GB2312/GBK 内 ⇒ 任何中文字体必有字形）
    expect(inner).toContain('\u00D7');
    // 既有意图：语义写在脸上
    expect(inner).toContain('取消');
    // 负向锁：杂项符号区的叉一个都不许回来
    expect(inner).not.toMatch(/[\u2715\u2716\u2717]/);
    // handler 未变：「取消这一句」的行为仍走 onVoiceAbort（静默收起，不是系统打断）
    expect(open).toMatch(/catchtap="onVoiceAbort"/);
  });

  it('P2 `d-close`：可见文本**恰好**是 U+00D7，不含 U+2715/2716/2717，仍绑 onMaskTap', () => {
    const { open, inner } = parts('d-close');
    // 纯图标、无文字兜底 ⇒ 锁得比 P1 更死：整个可见文本就只能是这一个字符
    expect(inner.trim()).toBe('\u00D7');
    // 负向锁
    expect(inner).not.toMatch(/[\u2715\u2716\u2717]/);
    // handler 未变：关闭抽屉仍走 onMaskTap（与点遮罩同一出口）
    expect(open).toMatch(/bindtap="onMaskTap"/);
  });
});
