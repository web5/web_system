/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-alignment-guards.test.ts
// 收口批（rd-engineer，2026-12-11 18:xx）· **零守护项补齐**
//
// 背景：独立复核（rd-tester）在 /tmp 沙箱把 8 条实现**逐条改坏**，跑全部 12 个账本套件，
// 结果「改坏仍全绿」——说明这 8 条只是**写对了**，没有被**守住**。本文件把每一条钉死，
// 一条变异对应一条（多）断言，命名里带变异编号：
//
//   M1  4 个页面的原生标题必须为空串（A1 只清 2 页 = 漏 2 页；改回「记一笔 / 账目 / 统计」要把红）
//   M2  `.fab` 必须是 116rpx 圆钮（不是 240×80 胶囊）
//   M3  `.rec-btn` 必须 `pointer-events:none` 且**圆心 = .fab 圆心**（B2 的两条硬要求）
//   M4  `services/asr` 的隐私授权入口必须真被调用（`requirePrivacyAuthorize`）
//   M7  手输页必须挂 `login-gate`（wxml 节点 + json 注册）
//   M8  首页必须仍有页内大标题（与 M1 配对：原生栏空 + 页内标题在）
//   M6a 手输页**未登录时零接口请求**（`loadCategories` / `submitSingle` 均 0 次）
//   M6d 手输页提交必须**调用 `buildCreateEntryDto`** 并把它的返回值原样交给 `submitSingle`
//        （自拼 dto 会丢 clientId/clientTs/source/parsePath/asrChannel/tzOffsetMin/agentDefId/modelId/fallbackUsed）
//
// ── 补守护批（2026-12-11 第二轮，依据 rd-tester 复验 §2 反过拟合表）──
//   M7 修正  原先「不剥 wxml 注释就匹配」⇒ 节点被 `<!-- -->` 包住（不渲染）仍全绿，属假守护。
//            现在 M7 的三条 wxml 断言**一律先剥注释**（`readWxmlLive`），见下方 describe 内的说明。
//   M9  弧带三态**必须是绑定**：`class="arc-wrap {{asrArc}}"`，不许写成字面量 `mid`
//        （写成字面量 ⇒ 弧带永远不高亮 ⇒ B1「左红右橙」手感全废，而旧用例全绿）
//   M10 手输页 `onShow` 必须**每次重判登录态**（`loggedInNow()` → `data.loggedIn` 重算）
//        （删掉重判 ⇒ 登录门首次生效、从别的页回来不再重判，而旧用例全绿）
//
// ⚠️ wxml / wxss / json 没有渲染环境 ⇒ 用「读源码文本 + 正则 / JSON.parse」断言（本仓既定形态）。
// ⚠️ **wxml 断言一律用 `readWxmlLive()`（先剥注释）**：注释里的节点不渲染，直接读原文是假守护。
// ⚠️ `export {}` 不能删（无 import/export 的 .ts 会被 TS 当全局脚本 ⇒ TS2451）。

import * as fs from 'fs';
import * as path from 'path';

const APP = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');
const readJson = (rel: string): any => JSON.parse(read(rel));

/**
 * wxml「活结构」：剥掉 `<!-- ... -->` 之后再断言。
 * 为什么非剥不可（2026-12-11 复验实测）：把 `<login-gate … />` 整段用注释包住，
 * 节点文本还在、正则照样命中，但真机上**不渲染** —— 登录墙没了，用例却全绿。
 * 同理，弧带 `{{asrArc}}` 若只出现在注释里，也必须算「没绑」。
 */
const stripWxmlComments = (src: string): string => src.replace(/<!--[\s\S]*?-->/g, '');
const readWxmlLive = (rel: string): string => stripWxmlComments(read(rel));

/**
 * 取 wxml 里所有 `class` 属性值，**按空白切成 token 数组**（第三轮订正 · A1）。
 * 为什么不再用 `class="arc-wrap {{asrArc}}"` 这种整串正则（2026-12-11 第三轮复验实测）：
 *   把属性值顺序对调成 `class="{{asrArc}} arc-wrap"` —— **语义完全等价**，旧正则却判红。
 *   假红比没守护更危险：下一个人遇到一次「等价重构就被拦」，反手一个 `.skip`，守护网自毁。
 * 所以这里只判**语义**：这个 class 属性值里有没有 `arc-wrap` 这个 token、有没有绑 `{{asrArc}}`、
 * 有没有写死 `mid/cancel/accept` 字面量 —— 与 token 顺序、`{{ asrArc }}` 的空格、节点形态无关。
 */
const normalizeMustache = (v: string): string =>
  v.replace(/\{\{([\s\S]*?)\}\}/g, (_m, inner: string) => '{{' + inner.trim() + '}}');

const classTokenSets = (wxml: string): string[][] =>
  [...wxml.matchAll(/\bclass\s*=\s*"([^"]*)"/g)].map((m) =>
    normalizeMustache(m[1])
      .split(/\s+/)
      .filter(Boolean),
  );

/** 取所有「class 里带某个类名 token」的属性值 token 数组 */
const classTokensWith = (wxml: string, cls: string): string[][] =>
  classTokenSets(wxml).filter((tokens) => tokens.includes(cls));

// ── D2 / M6a 需要「未登录」这一支真的能被执行 ──
// 改前 ledger-manual-auth.test.ts 的 mock 写死 `getToken: () => 'tk'`、`isLoggedOut: () => false`
// ⇒ `loggedInNow()` 恒 true，未登录分支**从未被执行**（复核实测全仓 `getToken` + null 命中 0 处）。
// 这里用可变的 mockState，让同一份模块的两种登录态都测得到。
const mockState = { token: 'tk', loggedOut: false };

jest.mock('../utils/request', () => ({
  get: jest.fn(async () => ({})),
  post: jest.fn(async () => ({})),
  request: jest.fn(async () => ({})),
  getToken: () => mockState.token,
  isLoggedOut: () => mockState.loggedOut,
  ERR_NOT_LOGGED_IN: 'NOT_LOGGED_IN',
}));

// 服务层全 mock：既能数「有没有发请求」，也能数「dto 是不是 buildCreateEntryDto 造的」
const mockLedger: any = {
  loadCategories: jest.fn(async () => []),
  submitSingle: jest.fn(async (dto: any) => ({ id: 1, dto })),
  buildCreateEntryDto: jest.fn((entry: any, note: string, now: number) => ({
    __fromBuildCreateEntryDto: true,
    ...entry,
    note: note || null,
    clientTs: now,
  })),
  normalizeText: jest.fn(async () => ({})),
  submitBatch: jest.fn(async () => ({})),
  isAgentEnabled: jest.fn(() => false),
  getLastRuleDropCount: jest.fn(() => 0),
  listEntries: jest.fn(async () => ({ items: [], total: 0 })),
  fetchSummary: jest.fn(async () => ({})),
  centsToYuan: (n: number) => (n / 100).toFixed(2),
  formatPeriodDay: (ms: number) => String(ms),
  CATEGORY_LABELS: {},
  CATEGORY_FALLBACK: [
    { code: 'food', label: '餐饮', direction: 'expense' },
    { code: 'shopping', label: '购物', direction: 'expense' },
    { code: 'salary', label: '工资', direction: 'income' },
  ],
};
jest.mock('../services/ledger', () => mockLedger);

jest.mock('../services/asr', () => ({
  startAsr: jest.fn(async () => false),
  releaseAsr: jest.fn(async () => null),
  cancelAsr: jest.fn(),
  onAsrState: jest.fn(() => () => {}),
  getAsrState: jest.fn(() => ({ phase: 'idle', seconds: 0, autoStopped: false })),
  getLastAsrFailure: jest.fn(() => null),
  onAsrAutoResult: jest.fn(() => () => {}),
}));

jest.mock('../services/agent-stream', () => ({ createAgentApi: () => ({ stream: () => {} }) }));
jest.mock('../services/ledger-agent', () => ({ getLastAgentTiming: jest.fn(() => null) }));

let capturedPage: any = null;

function makeManualPage(): any {
  capturedPage = null;
  require('../packageLedger/pages/ledger/manual/manual.ts');
  const page: any = { ...capturedPage };
  page.data = JSON.parse(JSON.stringify(capturedPage.data));
  page.setData = (patch: any) => Object.assign(page.data, patch);
  return page;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.resetModules();
  mockState.token = 'tk';
  mockState.loggedOut = false;
  capturedPage = null;
  (global as any).Page = (cfg: any) => {
    capturedPage = cfg;
  };
  (global as any).getApp = () => ({ radiusClassOf: () => '' });
  (global as any).wx = {
    navigateBack: jest.fn(),
    navigateTo: jest.fn(),
    showToast: jest.fn(),
    showModal: jest.fn(),
    hideLoading: jest.fn(),
    showLoading: jest.fn(),
  };
});

afterEach(() => {
  delete (global as any).Page;
  delete (global as any).wx;
  delete (global as any).getApp;
});

// ═══════════════════════════════════════════════════════════════
// M1 · 四个页面的原生标题必须为空（D4 就是漏了 list / statistics）
// ═══════════════════════════════════════════════════════════════
describe('M1 · A1 双标题：原生栏标题必须是空串（4 页，一页都不能漏）', () => {
  const pages = [
    'packageLedger/pages/ledger/index/index.json',
    'packageLedger/pages/ledger/manual/manual.json',
    'packageLedger/pages/ledger/list/list.json',
    'packageLedger/pages/ledger/statistics/statistics.json',
  ];

  it.each(pages)('%s 的 navigationBarTitleText === ""', (rel) => {
    const j = readJson(rel);
    expect(j.navigationBarTitleText).toBe('');
  });

  it.each(pages)('%s 不许改 navigationStyle（派单硬边界：不许改自绘 navbar）', (rel) => {
    const j = readJson(rel);
    expect(j.navigationStyle).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════
// M8 · 与 M1 配对：页内大标题必须还在（原生栏空 ≠ 页面没标题）
// ═══════════════════════════════════════════════════════════════
describe('M8 · 页内标题节点仍在（原生空 + 页内标题 = A1 的正解）', () => {
  it('首页 index.wxml 仍有页内大标题「语音记账」', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).toMatch(/<text class="title">语音记账<\/text>/);
  });

  it('手输页 manual.wxml 仍有页内标题「手动记一笔」', () => {
    // 2026-12-11 改「表单式」：页内标题从 `.m-ttl`（居中 32rpx，旁边有页内 ‹）改成
    // `.title`（44rpx / 700 页内大标题，无 ‹），与 index / list / statistics 三页同构。
    // M8 的意图不变：原生栏空 ≠ 页面没标题 —— 上面 4 条 json 断言仍钉着「原生栏仍空」，
    // 这条钉「页内标题还在」，两条合起来才是 A1 的正解（只改这条、不改原生栏）。
    const wxml = read('packageLedger/pages/ledger/manual/manual.wxml');
    expect(wxml).toMatch(/<text class="title">手动记一笔<\/text>/);
  });

  it('list / statistics 两页的页内标题也还在（清了原生栏不能连页内标题一起清）', () => {
    expect(read('packageLedger/pages/ledger/list/list.wxml')).toMatch(/<view class="title">账目<\/view>/);
    expect(read('packageLedger/pages/ledger/statistics/statistics.wxml')).toMatch(/<view class="title">统计<\/view>/);
  });
});

// ═══════════════════════════════════════════════════════════════
// M9 · B1 弧带三态**必须是绑定**（写死字面量 ⇒ 弧带永不亮，旧用例全绿）
// 依据：rd-tester 复验 §2 #5 —— `<view class="arc-wrap {{asrArc}}">` 改成
//       `<view class="arc-wrap mid">` 后 15 套件全绿、EXIT=0。守的是「弧带会跟着手势亮」，
//       不是「class 里出现过 asrArc 这个词」。
// 第三轮订正（2026-12-11，A1）：**不许把「属性值顺序 / 节点形态」写死**。上一版用整串正则
//       `class="arc-wrap\s+\{\{…` 判，属性值顺序对调（`class="{{asrArc}} arc-wrap"`，语义等价）
//       就红 ⇒ 假红。现在统一走 `classTokensWith()`：切成 token 后判「含不含这个 token」。
// B1 守漏（2026-12-11 第三轮）：光有绑定不够 —— 加一条 wxss 断言「cancel / accept 两套规则
//       真的换色 + 放大且不同」，否则删掉那 4 条 CSS（弧带永不亮）也会全绿。
// ═══════════════════════════════════════════════════════════════
describe('M9 · B1 弧带三态绑定：`arc-wrap` 必须绑 `{{asrArc}}`，不许写成字面量', () => {
  const live = () => readWxmlLive('packageLedger/pages/ledger/index/index.wxml');

  it('弧带容器的 class 里**绑着** `{{asrArc}}`（顺序无关，写死字面量才红）', () => {
    const wxml = live();
    const arcNodes = classTokensWith(wxml, 'arc-wrap');
    // 得真有这个容器（类名被改掉 / 整块被删 ⇒ 红）
    expect(arcNodes.length).toBeGreaterThan(0);
    for (const tokens of arcNodes) {
      // 🔴 语义：`arc-wrap` 所在的那个 class 属性值里，必须有 `{{asrArc}}` 这个 token。
      //    `class="arc-wrap {{asrArc}}"` 与 `class="{{asrArc}} arc-wrap"` **都算绑了**（顺序无关）。
      expect(tokens).toContain('arc-wrap');
      expect(tokens).toContain('{{asrArc}}');
      // 反向：不许把三态写死成字面量 token（写死任何一态都是「弧带永远那一态」）
      expect(tokens.filter((t) => /^(mid|cancel|accept)$/.test(t))).toEqual([]);
    }
  });

  it('录音钮 `.rec-btn` 也绑同一份三态（同一次按住、两个元素不许各自写死）', () => {
    const btnNodes = classTokensWith(live(), 'rec-btn');
    expect(btnNodes.length).toBeGreaterThan(0);
    for (const tokens of btnNodes) {
      expect(tokens).toContain('{{asrArc}}');
      expect(tokens.filter((t) => /^(mid|cancel|accept)$/.test(t))).toEqual([]);
    }
  });

  it('三态文案映射里 `cancel` 与 `accept` 两个字面量都在（绑定在、文案映射被改掉也要红）', () => {
    const wxml = live();
    // 锚点：index.wxml 的 `{{asrArc === 'cancel' ? '松手就取消…' : (asrArc === 'accept' ? … )}}`
    expect(wxml).toMatch(/asrArc === 'cancel'/);
    expect(wxml).toMatch(/asrArc === 'accept'/);
    // 三态文案必须落在**同一处三元表达式**里（拆成两处各写一半也算没写全）
    expect(wxml).toMatch(/asrArc === 'cancel'[\s\S]{0,200}asrArc === 'accept'/);
    // 弧心文案同理（`{{asrArc === 'cancel' ? '松手取消' : '松手就记'}}`）
    expect(wxml).toMatch(/asrArc === 'cancel'\s*\?\s*'松手取消'/);
  });

  it('三态绑定不许藏在注释里（剥注释后一个都不能少，与 M7 同一口径）', () => {
    const raw = read('packageLedger/pages/ledger/index/index.wxml');
    const countIn = (src: string): number => (src.match(/\{\{\s*asrArc\s*\}\}/g) || []).length;
    // 原文里确实有绑定；剥掉 `<!-- -->` 后**数量不许变少** ——
    // 少掉的部分就是「注释里的假绑定」（节点在、真机不渲染、弧带永远不亮）。
    expect(countIn(raw)).toBeGreaterThan(0);
    expect(countIn(live())).toBe(countIn(raw));
  });

  // 🔴 B1 守漏补强（2026-12-11 第三轮，依据 rd-tester 复验实测）：
  //   把 `.arc-wrap.cancel` / `.arc-wrap.accept` 的**换色 + 放大 4 条 CSS 全删掉**时，
  //   上一版全绿 —— 因为只断言了「wxml 里绑了 {{asrArc}} / 三态文案在」，没断言 CSS 真的会变样。
  //   结果就是：绑定在、类名在、弧带永远不亮。这里补「有视觉差异」这一层。
  it('B1 过阈值必须有视觉差异：`.arc-wrap.cancel` / `.arc-wrap.accept` 的换色与放大都在且不同', () => {
    // 先剥 wxss 注释：`index.wxss:143-155` 那段说明注释里就写着 `.arc-band.active{transform:scale(1.06)}`，
    // 不剥会把注释里的声明当成真声明（同一类假守护）。
    const wxss = read('packageLedger/pages/ledger/index/index.wxss').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules: Array<{ selector: string; decls: string }> = [...wxss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1].replace(/\s+/g, ' ').trim(),
      decls: m[2],
    }));
    const side = (state: string) => rules.filter((r) => new RegExp('\\.arc-wrap\\.' + state + '\\b').test(r.selector));

    /** 规则里所有「像颜色」的声明（`var(--x)` / `#hex` / `rgb[a]()`）—— 换 var 名也照样算换色 */
    const colorish = (rs: Array<{ selector: string; decls: string }>): string[] =>
      rs.flatMap((r) =>
        [...r.decls.matchAll(/([a-z-]+)\s*:\s*([^;]+)/g)]
          .filter((m) => /var\(--|#[0-9a-fA-F]{3,8}\b|\brgba?\(/.test(m[2]))
          .map((m) => `${m[1]}:${m[2].trim()}`),
      );
    /** `transform: scale(x)` 的倍数 */
    const scaleVals = (rs: Array<{ selector: string; decls: string }>): string[] =>
      rs.flatMap((r) => [...r.decls.matchAll(/transform\s*:\s*scale\(([^)]+)\)/g)].map((m) => m[1].trim()));

    const cancel = side('cancel');
    const accept = side('accept');
    // 两套规则都得在（删掉任何一侧 = 那个方向永远不高亮）
    expect(cancel.length).toBeGreaterThan(0);
    expect(accept.length).toBeGreaterThan(0);

    // ① 弧环本身的换色（最显眼那一档）：两侧都有颜色声明，且两边**不一样**
    const cancelRing = colorish(cancel.filter((r) => /\.arc-ring\b/.test(r.selector)));
    const acceptRing = colorish(accept.filter((r) => /\.arc-ring\b/.test(r.selector)));
    expect(cancelRing.length).toBeGreaterThan(0);
    expect(acceptRing.length).toBeGreaterThan(0);
    expect(cancelRing).not.toEqual(acceptRing);

    // ② 整套（含标签 / 弧心文案）：两侧颜色集合不同 —— 只断言「类名出现过」守不住「删掉换色」
    expect(colorish(cancel).length).toBeGreaterThan(0);
    expect(colorish(accept).length).toBeGreaterThan(0);
    expect(colorish(cancel)).not.toEqual(colorish(accept));

    // ③ 放大：两侧都以**同样的倍数**放大（删掉任何一侧 = 那一侧弧带永远不亮）
    const cancelScale = [...new Set(scaleVals(cancel))];
    const acceptScale = [...new Set(scaleVals(accept))];
    expect({ side: 'cancel', scale: cancelScale }).toEqual({ side: 'cancel', scale: acceptScale });
    expect(cancelScale.length).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════════
// M2 · A3：首页 FAB 必须是 116rpx 圆钮（改回 240×80 胶囊要把红）
// ═══════════════════════════════════════════════════════════════
describe('M2 · A3 圆钮：`.fab` 是 116rpx 正圆，不是胶囊', () => {
  /** 取某个 class 的规则块（顶层声明块） */
  const blockOf = (wxss: string, sel: string): string => {
    const re = new RegExp('(?:^|\\n)\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}');
    const m = wxss.match(re);
    if (!m) throw new Error(`找不到规则 ${sel}`);
    return m[1];
  };

  it('.fab 宽高都是 116rpx、border-radius:50%', () => {
    const b = blockOf(read('packageLedger/pages/ledger/index/index.wxss'), '.fab');
    expect(b).toMatch(/width:\s*116rpx/);
    expect(b).toMatch(/height:\s*116rpx/);
    expect(b).toMatch(/border-radius:\s*50%/);
    // 胶囊时代的特征：横向 padding + 宽不等于高，必须不再出现
    expect(b).not.toMatch(/padding:[^;]*44rpx/);
  });

  it('圆钮只留图标 + aria-label 兜可访问性（A3 去文字）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).toMatch(/class="fab [^"]*"[\s\S]{0,400}aria-label="按住说话记账"/);
    // emoji 麦克风必须已经不在渲染结构里（A3 明确不要 emoji）。
    // ⚠️ 要去注释再判：`index.wxml:112` 那段「改前是 …🎤 emoji…」的历史注释里还带着这个字符。
    const live = wxml.replace(/<!--[\s\S]*?-->/g, '');
    expect(live).not.toMatch(/🎤/);
    expect(live).toMatch(/<view class="fab-mic">/);
  });
});

// ═══════════════════════════════════════════════════════════════
// M3 · B2：录音态 72px 圆钮不许抢 touch，且圆心必须与 FAB 重合
// ═══════════════════════════════════════════════════════════════
describe('M3 · B2 录音钮：pointer-events:none + 圆心与 FAB 同高', () => {
  const wxss = () => read('packageLedger/pages/ledger/index/index.wxss');
  const blockOf = (sel: string): string => {
    const re = new RegExp('(?:^|\\n)\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}');
    const m = wxss().match(re);
    if (!m) throw new Error(`找不到规则 ${sel}`);
    return m[1];
  };
  /** 从 `bottom: calc(26rpx + env(...))` + `height: 144rpx` 算圆心距屏底（rpx → px 用 0.5） */
  const centerPx = (sel: string): number => {
    const b = blockOf(sel);
    const bottomRpx = Number((b.match(/bottom:\s*calc\((\d+)rpx/) || [])[1]);
    const heightRpx = Number((b.match(/height:\s*(\d+)rpx/) || [])[1]);
    expect(Number.isFinite(bottomRpx) && Number.isFinite(heightRpx)).toBe(true);
    return (bottomRpx + heightRpx / 2) * 0.5;
  };

  it('.rec-btn 有 pointer-events:none（钮不许变成事件目标）', () => {
    expect(blockOf('.rec-btn')).toMatch(/pointer-events:\s*none/);
  });

  it('两个圆钮圆心同高（B2 的核心几何：按下进面板时钮不跳位）', () => {
    expect(centerPx('.rec-btn')).toBe(centerPx('.fab'));
    expect(centerPx('.rec-btn')).toBe(49); // 26rpx/2 + 144rpx/2 = 13 + 36
  });

  it('两个圆钮共用同一条安全区基线（都带 env(safe-area-inset-bottom)）', () => {
    expect(blockOf('.rec-btn')).toMatch(/env\(safe-area-inset-bottom/);
    expect(blockOf('.fab')).toMatch(/env\(safe-area-inset-bottom/);
  });

  it('touch 由遮罩接：`.rec-dim` 绑了 move/end/cancel 三条，`.rec-btn` 一条都不绑', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    const dim = wxml.match(/<view\s+wx:if="\{\{panel === 's2'\}\}"\s+class="rec-dim"([\s\S]*?)>/);
    expect(dim).not.toBeNull();
    expect(dim![1]).toMatch(/catchtouchmove="onVoiceMove"/);
    expect(dim![1]).toMatch(/bindtouchend="onVoiceEnd"/);
    expect(dim![1]).toMatch(/bindtouchcancel="onVoiceCancel"/);
    const btn = wxml.match(/<view class="rec-btn[^"]*"[^>]*>/);
    expect(btn).not.toBeNull();
    expect(btn![0]).not.toMatch(/touch(start|move|end|cancel)=/);
  });
});

// M4（隐私授权入口真被调用）单独放在 `tests/asr-privacy-guard.test.ts`：
//   本文件必须 jest.mock('../services/asr') 才能加载页面，而 M4 测的正是 asr 真实现，
//   同一个文件里 mock 与真实现互斥（首版放这里，两个用例拿到的是 mock 的 false ⇒ 假红）。

// ═══════════════════════════════════════════════════════════════
// M7 · 手输页登录门（摘掉 login-gate 要把红）
// ═══════════════════════════════════════════════════════════════
describe('M7 · 手输页登录门（D2 的前置：先盖墙，不在提交处才失败）', () => {
  // 🔴 修正（2026-12-11 补守护批）：原版直接对 `read(...)` 原文匹配 —— 复验实测把
  //   `<login-gate … />` 整段用 `<!-- -->` 包住（节点在、不渲染）时两条正则**照样命中**、EXIT=0。
  //   现在一律先 `stripWxmlComments()` 剥注释，只认「活结构」。
  it('manual.json 注册了 login-gate 组件', () => {
    const j = readJson('packageLedger/pages/ledger/manual/manual.json');
    expect(j.usingComponents && j.usingComponents['login-gate']).toBe('/components/login-gate/index');
  });

  it('manual.wxml 真的挂了 <login-gate>，且绑了 bind:logged（剥注释后判）', () => {
    const wxml = readWxmlLive('packageLedger/pages/ledger/manual/manual.wxml');
    expect(wxml).toMatch(/<login-gate[\s\S]{0,300}bind:logged="onLogged"/);
    expect(wxml).toMatch(/wx:if="\{\{!loggedIn\}\}"/);
  });

  it('登录门不许被 wxml 注释包住（注释里的节点不渲染 = 墙没了）', () => {
    // 单独一条，失败信息直指病根：改坏方式就是「节点还在、但被 <!-- --> 包住」
    const raw = read('packageLedger/pages/ledger/manual/manual.wxml');
    const live = stripWxmlComments(raw);
    expect(live).toMatch(/<login-gate/);
    // 原文里有、剥完没有 ⇒ 说明它正好活在注释里
    expect(raw).toMatch(/<login-gate/); // 先确认原文确实有（否则上一条已经红了）
    expect(live.match(/<login-gate/g)!.length).toBe(1);
  });

  it('首页 index.wxml / index.json 的登录门没被顺手摘掉（回归兜底，同样剥注释）', () => {
    const j = readJson('packageLedger/pages/ledger/index/index.json');
    expect(j.usingComponents && j.usingComponents['login-gate']).toBe('/components/login-gate/index');
    expect(readWxmlLive('packageLedger/pages/ledger/index/index.wxml')).toMatch(/<login-gate/);
  });
});

// ═══════════════════════════════════════════════════════════════
// M10 · 手输页 `onShow` 必须每次重判登录态
// 依据：rd-tester 复验 §2 #8 —— 删掉 `onShow` 里「登录门前置：每次都重判」三行后
//       15 套件全绿（全仓 15 套件里没有一条对**手输页**调 `onShow`）。
//       后果：登录门只在首次进页生效，从设置页退出登录再返回 ⇒ 墙不落、表单照填、提交才失败。
// ═══════════════════════════════════════════════════════════════
describe('M10 · 手输页 onShow 重判登录态（D2：返回也要重判）', () => {
  /** 剥掉 TS 注释后的「活代码」——注释里讲历史允许，代码里判据不许只在注释里 */
  const codeOf = (rel: string): string =>
    read(rel)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  it('静态：onShow 函数体内真的调了登录态判定（不是只改圆角档位）', () => {
    const ts = codeOf('packageLedger/pages/ledger/manual/manual.ts');
    const at = ts.indexOf('onShow(');
    expect(at).toBeGreaterThan(-1);
    const body = ts.slice(at, at + 400);
    expect(body).toMatch(/loggedInNow\(\)/);
    // 重判结果必须落回 data.loggedIn（login-gate 的 wx:if 绑的就是它）
    expect(body).toMatch(/loggedIn/);
    expect(body).toMatch(/setData\(\s*\{\s*loggedIn/);
  });

  it('运行时：token 掉线后 onShow ⇒ data.loggedIn 由 true 变 false（登录墙重新盖上）', () => {
    mockState.token = 'tk';
    const page = makeManualPage();
    expect(page.data.loggedIn).toBe(true); // 进页时是登录态

    mockState.token = ''; // 在别的页退出登录 / token 过期
    page.onShow();

    expect(page.data.loggedIn).toBe(false);
  });

  it('运行时：反向也成立（未登录 → 登录后返回，墙要收起，不许只往 false 方向动）', () => {
    mockState.token = '';
    const page = makeManualPage();
    page.onShow();
    expect(page.data.loggedIn).toBe(false);

    mockState.token = 'tk'; // 在登录页登录完返回
    page.onShow();
    expect(page.data.loggedIn).toBe(true);
  });

  it('运行时：isLoggedOut()=true（被别的页踢下线）在 onShow 里同样按未登录处理', () => {
    mockState.token = 'tk';
    mockState.loggedOut = true;
    const page = makeManualPage();
    page.onShow();
    expect(page.data.loggedIn).toBe(false);
  });

  it('对照组：登录态没变时 onShow 不重复 setData（幂等，避免无谓刷新）', () => {
    mockState.token = 'tk';
    const page = makeManualPage();
    const seen: any[] = [];
    page.setData = (patch: any) => {
      seen.push(patch);
      Object.assign(page.data, patch);
    };
    page.onShow();
    expect(seen.every((p) => !('loggedIn' in p))).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════
// M6a / D2 · 手输页未登录零接口请求（全仓此前**零覆盖**）
// ═══════════════════════════════════════════════════════════════
describe('M6a / D2 · 手输页未登录时零接口请求', () => {
  it('未登录进页（onLoad）→ loadCategories / submitSingle 都是 0 次，且不崩', () => {
    mockState.token = '';
    const page = makeManualPage();
    expect(() => page.onLoad()).not.toThrow();
    expect(mockLedger.loadCategories).toHaveBeenCalledTimes(0);
    expect(mockLedger.submitSingle).toHaveBeenCalledTimes(0);
    // 未登录也得有分类默认值（否则登录后是「分类未选」的死状态）
    expect(page.data.chips.length).toBeGreaterThan(0);
    expect(page.data.form.categoryCode).toBe(page.data.chips[0].code);
  });

  it('对照组：登录后进页（onLoad）→ loadCategories 会发 1 次（证明上面那条不是「因为页根本没接线」）', () => {
    mockState.token = 'tk';
    mockState.loggedOut = false;
    const page = makeManualPage();
    page.onLoad();
    expect(mockLedger.loadCategories).toHaveBeenCalledTimes(1);
  });

  it('isLoggedOut()=true（被别的页踢下线）也按未登录处理 → 零请求', () => {
    mockState.token = 'tk';
    mockState.loggedOut = true;
    const page = makeManualPage();
    expect(() => page.onLoad()).not.toThrow();
    expect(mockLedger.loadCategories).toHaveBeenCalledTimes(0);
  });
});

// ═══════════════════════════════════════════════════════════════
// M6d · 提交必须走 buildCreateEntryDto（自拼 dto 会把 9 个契约字段丢光）
// ═══════════════════════════════════════════════════════════════
describe('M6d · 手输提交走同一契约：buildCreateEntryDto → submitSingle', () => {
  it('manualSubmit 调用 buildCreateEntryDto，并把它的返回值原样交给 submitSingle', async () => {
    const page = makeManualPage();
    page.setData({
      form: {
        ...page.data.form,
        amountCents: 3500,
        categoryCode: 'food',
        direction: 'expense',
        noteText: '午饭',
        dateOffset: 0,
      },
      formCanSubmit: true,
    });

    await page.manualSubmit();

    expect(mockLedger.buildCreateEntryDto).toHaveBeenCalledTimes(1);
    // 入参三件：entry 字段 / note / now（时间由调用方传，便于测试与复现）
    const args = mockLedger.buildCreateEntryDto.mock.calls[0];
    expect(args[0].amountCents).toBe(3500);
    expect(args[0].direction).toBe('expense');
    expect(args[0].categoryCode).toBe('food');
    expect(typeof args[0].occurredAtMs).toBe('number');
    expect(args[1]).toBe('午饭');
    expect(typeof args[2]).toBe('number');

    // 🔴 真正守「不是自拼对象」的一条：交给 submitSingle 的必须是 build 的返回引用
    const built = mockLedger.buildCreateEntryDto.mock.results[0].value;
    expect(mockLedger.submitSingle).toHaveBeenCalledTimes(1);
    expect(mockLedger.submitSingle.mock.calls[0][0]).toBe(built);
    expect(built.__fromBuildCreateEntryDto).toBe(true);

    // 成功后回上一层（Q6 的返回链）
    expect((global as any).wx.navigateBack).toHaveBeenCalledWith({ delta: 1 });
  });

  it('金额非法时不提交（一条都不发，也不 build）', async () => {
    const page = makeManualPage();
    page.setData({ form: { ...page.data.form, amountCents: null }, formCanSubmit: false });
    await page.manualSubmit();
    expect(mockLedger.buildCreateEntryDto).toHaveBeenCalledTimes(0);
    expect(mockLedger.submitSingle).toHaveBeenCalledTimes(0);
    expect(page.data.form.amountErr).toBe(true);
  });
});
