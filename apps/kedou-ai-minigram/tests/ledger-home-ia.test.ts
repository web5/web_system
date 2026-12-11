/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-home-ia.test.ts
// UI 原型对齐 · **卡5（IA 重排 R01–R09）** 的用例（rd-engineer，2026-12-11）
//
// 卡5 是本单风险最高的一卡：把「记一笔」的落点改成「账本首页」，输入降为二级动作。
// 断言分两类：
//   ① **行为**：本月汇总 / 按日分组 / 空态 / mode 切换 / **未登录零请求**；
//   ② **结构**（fs 读源码）：home 模式不含 input、条目不可点（R04 阻塞）、
//      「查看账目/统计」入口消失、list 页筛选条仍在（R09 保留）、navigateTo 计数（Q6 后为 2 处）。
//
// ⚠️ Q6（2026-12-11）变更：手输从「同页 mode」改成**独立页** `pages/ledger/manual/manual`。
//    因此本文件里 3 条断言按新口径重写（不是删掉）：
//      · 「默认进页是账本首页」：原判 `data.mode === 'home'`，现判「首页无表单 + 手输在另一页」；
//      · R06「＋ 进手输」：原判 `mode === 'manual'`，现判 `navigateTo` 到手输页；
//      · navigateTo 计数：1 → 2（list + 手输页）。
//
// ⚠️ `export {}` 不能删：TS 把无 import/export 的 .ts 当全局脚本，与其它页面测试的
//    顶层同名变量冲突（TS2451）。

import * as fs from 'fs';
import * as path from 'path';

// ── wxml 结构解析（2026-12-11 第三轮订正 · A2 / B1 守漏）─────────────────────────
// 上一版 R09 用 `/<view[^>]*>[^<]*查看统计[^<]*<\/view>/` 定位统计入口 —— 给「查看统计」外包
// 一层 `<text>`（**等价结构**）就判红 ⇒ 假红，下一个人遇到就会 `.skip`，守护网自毁。
// 这里改成「解析成元素树，再判语义归属」：
//   · 文案落在哪个节点上（与写的 `<view>` / `<text>` / 层级无关）
//   · 它自己或**就近父级**有没有 `bindtap="goStats"`（允许多层包裹）
//   · 它自己和就近父级上有没有 `hidden` / `wx:if="{{false}}"` / 行内 `display:none`
type WxmlEl = { tag: string; attrs: string; children: WxmlEl[]; text: string };

const parseWxml = (wxml: string): WxmlEl => {
  const root: WxmlEl = { tag: '#root', attrs: '', children: [], text: '' };
  const stack: WxmlEl[] = [root];
  let i = 0;
  let textStart = 0;
  while (i < wxml.length) {
    const lt = wxml.indexOf('<', i);
    if (lt < 0) break;
    // 注释当作「不存在的节点」：先把注释之前的文本归位，再从注释**之后**继续（注释内容整体丢弃）
    if (wxml.startsWith('<!--', lt)) {
      const end = wxml.indexOf('-->', lt);
      stack[stack.length - 1].text += wxml.slice(textStart, lt);
      textStart = end < 0 ? wxml.length : end + 3;
      i = textStart;
      continue;
    }
    // 找这个标签的 `>`：跳过引号内、以及 `{{ }}` 内的内容
    // （属性里写 `a < b` / `a > b` 很常见，不跳过会把标签截断成假结构）
    let j = lt + 1;
    let quote = '';
    let depth = 0;
    while (j < wxml.length) {
      const ch = wxml[j];
      if (quote) {
        if (ch === quote) quote = '';
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === '{' && wxml[j + 1] === '{') {
        depth += 1;
        j += 2;
        continue;
      }
      if (ch === '}' && wxml[j + 1] === '}' && depth > 0) {
        depth -= 1;
        j += 2;
        continue;
      }
      if (ch === '>' && depth === 0) break;
      j += 1;
    }
    if (j >= wxml.length) break;
    const raw = wxml.slice(lt, j + 1);
    // 文本记到「当前打开的最内层元素」上
    stack[stack.length - 1].text += wxml.slice(textStart, lt);
    textStart = j + 1;
    i = j + 1;

    const m = raw.match(/^<\s*(\/?)\s*([A-Za-z][\w-]*)([\s\S]*?)\/?>$/);
    if (!m) continue; // `<!DOCTYPE …>` 之类，忽略
    const tag = m[2];
    const attrs = m[3];
    if (m[1] === '/') {
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].tag === tag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const el: WxmlEl = { tag, attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(el);
    if (!/\/\s*>$/.test(raw)) stack.push(el); // 自闭合标签不进栈
  }
  stack[stack.length - 1].text += wxml.slice(textStart);
  return root;
};

const walkWxml = (el: WxmlEl, fn: (el: WxmlEl, ancestors: WxmlEl[]) => void, ancestors: WxmlEl[] = []): void => {
  fn(el, ancestors);
  for (const c of el.children) walkWxml(c, fn, [...ancestors, el]);
};

/** 节点的整棵子树文案（含自身文本） */
const subtreeText = (el: WxmlEl): string => el.text + el.children.map(subtreeText).join('');

const hasGoStats = (attrs: string): boolean => /(?:bindtap|bind:tap|catchtap|catch:tap)\s*=\s*"goStats"/.test(attrs);

/** 可在用例里改的 mock 状态（名字必须以 mock 开头，jest.mock 工厂才允许引用） */
const mockState = { token: 'tk' as string };

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => mockState.token,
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

let capturedPage: any = null;

function makePage(): any {
  const page: any = { ...capturedPage };
  page.data = JSON.parse(JSON.stringify(capturedPage.data));
  page.setData = (patch: any) => Object.assign(page.data, patch);
  return page;
}

const NOW = Date.now();
const DAY = 86400000;

/** 两笔支出（今天）+ 一笔收入（今天）+ 一笔支出（昨天） */
function fakeItems() {
  return [
    { id: '1', clientId: 'c1', direction: 'expense', amountCents: 3500, categoryCode: 'food', note: '午饭', occurredAtMs: NOW - 3600_000, clientTs: NOW, source: 'voice' },
    { id: '2', clientId: 'c2', direction: 'expense', amountCents: 1850, categoryCode: 'transport', note: '', occurredAtMs: NOW - 7200_000, clientTs: NOW, source: 'manual' },
    { id: '3', clientId: 'c3', direction: 'income', amountCents: 1200000, categoryCode: 'salary', note: '工资', occurredAtMs: NOW - 10800_000, clientTs: NOW, source: 'manual' },
    { id: '4', clientId: 'c4', direction: 'expense', amountCents: 2000, categoryCode: 'food', note: '早饭', occurredAtMs: NOW - DAY, clientTs: NOW, source: 'voice' },
  ];
}

function fakeSummary() {
  return {
    groupBy: 'category' as const,
    fromMs: 0, toMs: NOW, tzOffsetMin: 480,
    totalCents: 1205350,
    count: 4,
    buckets: [
      { key: 'food', amountCents: 5500, count: 2 },
      { key: 'transport', amountCents: 1850, count: 1 },
      { key: 'salary', amountCents: 1200000, count: 1 },
    ],
  };
}

beforeEach(() => {
  jest.resetModules();
  mockState.token = 'tk';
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

/** 把汇总/列表接口都换成桩，再跑一次 loadHome */
async function loadHomeWith(items: any[], sum: any) {
  const ledger = require('../services/ledger');
  const list = jest.spyOn(ledger, 'listEntries').mockResolvedValue({ items, total: items.length, limit: 50, offset: 0 });
  const summary = jest.spyOn(ledger, 'fetchSummary').mockResolvedValue(sum);
  const page = makePage();
  await page.loadHome();
  return { page, list, summary };
}

// ═══════════════════════════════════════════════════════════════
// R01 · 落点 = 账本首页
// ═══════════════════════════════════════════════════════════════
describe('卡5 · R01 记账落点改为账本首页', () => {
  it('默认进页就是账本首页（不是输入表单；手输已独立成页，Q6）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    const ts = read('packageLedger/pages/ledger/index/index.ts');
    // Q6：本页不再有 `mode` 状态机，也**不再内嵌手输表单** —— 表单字段与提交都搬到了
    // `packageLedger/pages/ledger/manual/manual.wxml|ts`（同一个提交链路，见该页测试）。
    expect(ts).not.toMatch(/^\s*mode: 'home' as/m); // data 里不再声明 mode
    expect(ts).not.toMatch(/this\.data\.mode/);      // 也没有任何地方再读 mode
    expect(wxml).not.toMatch(/bindtap="manualSubmit"/);
    expect(wxml).not.toMatch(/bindinput="formAmount"/);
  });

  it('首页只有账本内容：五字段表单在独立的手输页里（Q6）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    // 首页**没有**手输表单：断言表单专属入口不存在（抽屉里的 input 是「确认识别结果」，
    // 不是手输表单，所以这里不能简单断言「全文没有 input」）。
    expect(wxml).not.toMatch(/<textarea/);
    expect(wxml).not.toMatch(/bindtap="recognize"/);
    // A-1（2026-12-11）后 `.m-nav` 全仓消失 ⇒ 继续拿它做负向断言会变成「恒真空壳」（永远通过）。
    // 改成钉手输页**专属**的三个新造类名：它们只可能出现在手输页，
    // 首页出现任何一个都说明手输表单残片又被搬回首页了。
    // ⚠️ 不能把 `class="hd"` 放进负向断言：首页 index.wxml 自己就有（标题栏，index.wxss 有同名规则）。
    expect(wxml).not.toMatch(/class="f-inp|class="f-lbl|class="f-row/);
    const manual = read('packageLedger/pages/ledger/manual/manual.wxml');
    expect(manual).toMatch(/<input/);
    expect(manual).toMatch(/bindtap="manualSubmit"/);
    // A-1：页内导航从 `.m-nav`（居中 32rpx + 页内 ‹）改成 `.hd` + `.title`（44rpx 页内大标题、无 ‹）。
    // 意图不变：钉住「手输五字段表单确实在这个独立页里」，并钉住它现在的标题形态。
    expect(manual).toMatch(/class="hd"/);
    expect(manual).toMatch(/<text class="title">手动记一笔<\/text>/);
  });

  it('FAB 显隐只看浮层开合（手输已独立成页，本页没有「手输模式」要避让）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    // Q6：原表达式首段是 `mode === 'home'`，state machine 已删 ⇒ 现在直接从 `!drawerOpen` 起判。
    expect(wxml).toMatch(/wx:if="\{\{!drawerOpen/);
    expect(wxml).not.toMatch(/mode === 'home'/);
  });

  it('记完不跳页：提交成功后回首页就地刷新（navigateTo 共 2 处：list + 手输页）', () => {
    const ts = read('packageLedger/pages/ledger/index/index.ts');
    const nav = ts.match(/wx\.navigateTo\(/g) || [];
    // Q6（2026-12-11）：1 → 2，新增的是 goManual() → 手输页。
    // 记账提交（confirmSingle / confirmBatch）仍然一处 navigateTo 都没有 —— 就地 loadHome() 刷新。
    expect(nav).toHaveLength(2);
    // 两个提交成功分支都调 loadHome()
    const confirm = ts.slice(ts.indexOf('async confirmSingle'), ts.indexOf('// ── R29/R30/R33'));
    expect((confirm.match(/void this\.loadHome\(\)/g) || [])).toHaveLength(2);
  });
});

// ═══════════════════════════════════════════════════════════════
// R02 · 本月汇总（支出 / 收入 / 结余）
// ═══════════════════════════════════════════════════════════════
describe('卡5 · R02 本月汇总', () => {
  it('支出/收入按类目方向拆（summary 无 direction 参数，靠字典方向）', async () => {
    const { page } = await loadHomeWith(fakeItems(), fakeSummary());
    expect(page.data.monthExpenseYuan).toBe('73.50');   // food 55.00 + transport 18.50
    expect(page.data.monthIncomeYuan).toBe('12000.00');
    expect(page.data.monthBalanceYuan).toBe('11926.50');
    expect(page.data.monthCount).toBe(4);
  });

  it('结余为负时带负号（不是绝对值）', async () => {
    const sum = fakeSummary();
    sum.buckets = [{ key: 'food', amountCents: 5000, count: 1 }];
    sum.count = 1;
    const { page } = await loadHomeWith([], sum);
    expect(page.data.monthExpenseYuan).toBe('50.00');
    expect(page.data.monthIncomeYuan).toBe('0.00');
    expect(page.data.monthBalanceYuan).toBe('-50.00');
  });

  it('查的是**本月**窗口（fromMs 落在本月 1 日，toMs 落在本月末）', async () => {
    const { list, summary } = await loadHomeWith([], fakeSummary());
    const q = list.mock.calls[0][0] as { fromMs: number; toMs: number; limit: number };
    const nowLocal = new Date(NOW + 480 * 60000);
    const fromLocal = new Date(q.fromMs + 480 * 60000);
    const toLocal = new Date(q.toMs + 480 * 60000);
    expect(fromLocal.getUTCMonth()).toBe(nowLocal.getUTCMonth());
    expect(fromLocal.getUTCDate()).toBe(1);
    expect(toLocal.getUTCMonth()).toBe(nowLocal.getUTCMonth()); // 末毫秒仍属本月
    expect(q.limit).toBe(50);                                     // 条目流有上限，汇总不靠它求和
    expect(summary).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════
// R03 · 按日分组条目流
// ═══════════════════════════════════════════════════════════════
describe('卡5 · R03 按日分组', () => {
  it('天头 = 今天 / 昨天，且带当日小计', async () => {
    const { page } = await loadHomeWith(fakeItems(), fakeSummary());
    const g = page.data.dayGroups;
    expect(g).toHaveLength(2);
    expect(g[0].dayText).toMatch(/^今天 /);
    expect(g[1].dayText).toMatch(/^昨天 /);
    // 今天：两笔支出 35.00 + 18.50，一笔收入 12000.00
    expect(g[0].sumText).toBe('支出 ¥53.50 · 收入 ¥12000.00');
    expect(g[1].sumText).toBe('支出 ¥20.00');
  });

  it('条目行有类目首字 / 标题 / 时段·来源 / 带符号金额', async () => {
    const { page } = await loadHomeWith(fakeItems(), fakeSummary());
    const it0 = page.data.dayGroups[0].items[0];
    expect(it0.iconText).toBe('餐');
    expect(it0.title).toBe('午饭');          // 有备注用备注
    expect(it0.sub).toMatch(/· 语音记账$/);
    expect(it0.moneyText).toBe('-35.00');
    const income = page.data.dayGroups[0].items.find((x: any) => x.income);
    expect(income.moneyText).toBe('+12000.00');
  });

  it('没备注的条目用类目名当标题（不显示空白行）', async () => {
    const { page } = await loadHomeWith(fakeItems(), fakeSummary());
    const noNote = page.data.dayGroups[0].items.find((x: any) => x.title === '交通');
    expect(noNote).toBeTruthy();
  });
});

// ═══════════════════════════════════════════════════════════════
// R05 · 空态
// ═══════════════════════════════════════════════════════════════
describe('卡5 · R05 空态', () => {
  it('0 笔 → dayGroups 空 + homeLoaded（空态只在加载完才出，不闪）', async () => {
    const sum = { ...fakeSummary(), buckets: [], count: 0, totalCents: 0 };
    const { page } = await loadHomeWith([], sum);
    expect(page.data.dayGroups).toHaveLength(0);
    expect(page.data.homeLoaded).toBe(true);
    expect(page.data.homeLoading).toBe(false);
  });

  it('空态文案四段里的三段在（第四段「能改能删」故意不落，见产物 L12）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).toMatch(/还没有一笔账/);
    expect(wxml).toMatch(/按底下那个橙色的圆钮说一句，或者直接手输。/);
    expect(wxml).toMatch(/手输试试 → 午饭三十五/);
    // 只断言**渲染块内**没有第四段（注释里提到这句话是说明「为什么不落」，不算渲染）
    const emptyBlock = wxml.slice(wxml.indexOf('<view class="empty"'), wxml.indexOf('<view class="home-state"'));
    expect(emptyBlock).not.toMatch(/每一笔都能改/);
  });
});

// ═══════════════════════════════════════════════════════════════
// R06 / R07 / R09 · 入口
// ═══════════════════════════════════════════════════════════════
describe('卡5 · R06 导航「＋」/ R07 入口收敛 / R09 筛选条保留', () => {
  it('R06 「＋」进手输独立页；从手输页返回时首页会重拉（Q6）', async () => {
    const { page } = await loadHomeWith(fakeItems(), fakeSummary());
    page.goManual();
    // Q6：手输是**真页面**（navigateTo），不再是 setData 切 mode
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({ url: '/packageLedger/pages/ledger/manual/manual' });
    expect(page.data.mode).toBeUndefined(); // 状态机已删，留着会误导下一个人

    const list = require('../services/ledger').listEntries as jest.Mock;
    const before = list.mock.calls.length;
    // onShow 里要取 getApp()（圆角档位），测试环境没有 App 实例，这里给最小桩
    (global as any).getApp = () => ({ radiusClassOf: () => '' });
    page.onShow(); // 手输页 navigateBack 回来触发的是 onShow（页内已无 goHome）
    delete (global as any).getApp;
    await new Promise((r) => setTimeout(r, 0)); // loadHome 是 void 调用，等一轮宏任务
    expect(list.mock.calls.length).toBe(before + 1); // 回首页会刷新，新账立刻可见
  });

  it('R07/Q1 进 list 的入口只剩 1 处，且在条目流底部（hero 上的「全部 ›」已删）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    expect(wxml).not.toMatch(/查看账目/);
    // Q1（2026-12-11）：原型 hero 只有汇总、没有入口 ⇒ hero 上的「全部 ›」删掉；
    // 弱化入口改挂条目流底部，全页仍**只有一处**进 list。
    expect(wxml).not.toMatch(/class="hero-all"/);
    expect(wxml).not.toMatch(/bindtap="goList">全部 ›/);
    expect(wxml).toMatch(/bindtap="goList">查看全部账目 ›/);
    expect((wxml.match(/bindtap="goList"/g) || [])).toHaveLength(1);
    // 统计入口不在首页（按裁定只经 list）
    expect(wxml).not.toMatch(/statistics/);
  });

  it('R09 list 页筛选条保留 + 统计入口**可点**（文案与 bindtap 归属同一入口、且没被藏起来，剥注释后判）', () => {
    const rawWxml = read('packageLedger/pages/ledger/list/list.wxml');
    // 🔴 补守护（2026-12-11，依据 rd-tester 复验 §2 延伸 #4b）：
    //   原版只 `toMatch(/查看统计/)` —— 把 `bindtap="goStats"` 摘掉（文案还在、入口点不动）后
    //   15 套件全绿。现在三件事都要：① 先剥 wxml 注释（注释里的节点不渲染）；
    //   ② 文案与绑定必须**归属同一个入口**（与 `<view>`/`<text>` 节点形态无关）；
    //   ③ 入口不许被 hidden / wx:if="{{false}}" / display:none 藏起来（点不到 = 没有入口）；
    //   且 list.ts 的 goStats 真的 navigateTo 统计页。
    const listWxml = rawWxml.replace(/<!--[\s\S]*?-->/g, '');
    expect(listWxml).toMatch(/filters/);
    expect(listWxml).toMatch(/近 30 天|近30天/);

    // ① 文案「查看统计」落在一个节点上，且**它自己或就近父级**绑了 goStats
    //    （第三轮订正 A2：与 `<view>` 还是 `<text>`、包几层**无关**，只判语义归属）
    const root = parseWxml(listWxml);
    const textHits: Array<{ el: WxmlEl; ancestors: WxmlEl[] }> = [];
    walkWxml(root, (el, ancestors) => {
      if (el.text.includes('查看统计')) textHits.push({ el, ancestors });
    });
    // 入口恰一个（多一个「查看统计」= 重复入口 / 死链）
    expect(textHits).toHaveLength(1);
    const entryChain = [textHits[0].el, ...textHits[0].ancestors.slice().reverse()].filter((e) => e.tag !== '#root');
    // 就近 3 层（自己 / 外包一层 <text> / 再包一层容器）之内必须有 goStats 绑定 ——
    // 但不许把绑定挂到整页根节点上充数。
    expect({ chain: entryChain.slice(0, 3).map((e) => e.tag), bound: entryChain.slice(0, 3).some((e) => hasGoStats(e.attrs)) }).toEqual({
      chain: entryChain.slice(0, 3).map((e) => e.tag),
      bound: true,
    });

    // ② 反向：绑定挂到别处（文案节点无绑定、另有一个空 goStats 节点）也不算守住。
    //    绑定节点恰 1 个，且它**子树文案**里必须有「查看统计」。
    const boundEls: WxmlEl[] = [];
    walkWxml(root, (el) => {
      if (hasGoStats(el.attrs)) boundEls.push(el);
    });
    expect(boundEls).toHaveLength(1);
    expect(subtreeText(boundEls[0])).toMatch(/查看统计/);

    // ③ 🔴 B1 守漏（2026-12-11 第三轮，rd-tester 实测：给入口加 `hidden="{{true}}"` 后全绿）：
    //    「点不到的入口 = 没有入口」。入口节点（及就近 2 层容器）上不许 hidden / wx:if="{{false}}"，
    //    行内 style 与 wxss 里也不许 display:none 作用在它身上。
    const visChain = entryChain.slice(0, 3);
    for (const e of visChain) {
      expect({ tag: e.tag, hidden: /\bhidden\b/.test(e.attrs) }).toEqual({ tag: e.tag, hidden: false });
      expect({ tag: e.tag, ifFalse: /wx:if\s*=\s*"\{\{\s*(?:false|!\s*true)\s*\}\}"/.test(e.attrs) }).toEqual({
        tag: e.tag,
        ifFalse: false,
      });
      expect({ tag: e.tag, inlineNone: /style\s*=\s*"[^"]*display\s*:\s*none/.test(e.attrs) }).toEqual({
        tag: e.tag,
        inlineNone: false,
      });
    }
    // wxss：入口自己的类名（`.foot`）不许被任何 `display:none` 规则命中
    const entryClasses = visChain
      .flatMap((e) => ((e.attrs.match(/\bclass\s*=\s*"([^"]*)"/) || [])[1] || '').split(/\s+/))
      .filter(Boolean);
    expect(entryClasses.length).toBeGreaterThan(0);
    const listWxss = read('packageLedger/pages/ledger/list/list.wxss').replace(/\/\*[\s\S]*?\*\//g, '');
    const hidingSelectors = [...listWxss.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((m) => /display\s*:\s*none/.test(m[2]))
      .map((m) => m[1].replace(/\s+/g, ' ').trim())
      .filter((sel) =>
        entryClasses.some((c) => new RegExp('\\.' + c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])').test(sel)),
      );
    expect({ classes: entryClasses, hidingRules: hidingSelectors }).toEqual({ classes: entryClasses, hidingRules: [] });

    // ④ list.ts 里 goStats 存在，且真的跳统计页（不是空函数 / 跳到别处）
    const ts = read('packageLedger/pages/ledger/list/list.ts')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    const fn = ts.match(/goStats\s*\(\s*\)\s*\{([\s\S]{0,300}?)\n\s*\},/);
    expect(fn).not.toBeNull();
    expect(fn![1]).toMatch(/navigateTo\(\s*\{\s*url:\s*'\/packageLedger\/pages\/ledger\/statistics\/statistics'/);

    // ⑤ 运行时：真调一次（页面里 goStats 必须是个能跑的 handler）
    capturedPage = null;
    require('../packageLedger/pages/ledger/list/list.ts');
    const listPage = makePage();
    expect(typeof listPage.goStats).toBe('function');
    listPage.goStats();
    expect((global as any).wx.navigateTo).toHaveBeenCalledWith({
      url: '/packageLedger/pages/ledger/statistics/statistics',
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// 硬约束② · 未登录零接口请求（卡5 最容易破的一条）
// ═══════════════════════════════════════════════════════════════
describe('卡5 · 硬约束② 未登录零接口请求', () => {
  it('无 token 时 loadHome 一个请求都不发', async () => {
    mockState.token = '';
    const ledger = require('../services/ledger');
    const list = jest.spyOn(ledger, 'listEntries');
    const summary = jest.spyOn(ledger, 'fetchSummary');
    const page = makePage();

    await page.loadHome();

    expect(list).not.toHaveBeenCalled();
    expect(summary).not.toHaveBeenCalled();
    expect(page.data.dayGroups).toHaveLength(0);
  });

  it('未登录 onLoad 不发首页请求，登录后 onLogged 才补拉', async () => {
    mockState.token = '';
    const ledger = require('../services/ledger');
    const list = jest.spyOn(ledger, 'listEntries').mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 });
    const summary = jest.spyOn(ledger, 'fetchSummary').mockResolvedValue({ ...fakeSummary(), buckets: [], count: 0 });
    const page = makePage();

    page.onLoad();
    await Promise.resolve();
    expect(list).not.toHaveBeenCalled();

    // 登录成功：token 有了，onLogged 才应该开始拉数据
    mockState.token = 'tk';
    page.onLogged();
    await new Promise((r) => setTimeout(r, 0));
    expect(list).toHaveBeenCalled();
    expect(summary).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════
// R04 · 阻塞项的证据（不是「忘了做」，是缺接口）
// ═══════════════════════════════════════════════════════════════
describe('卡5 · R04 条目可点「改这一笔」——阻塞（缺 PATCH 接口）', () => {
  it('条目节点**没有** bindtap（不挂死入口）', () => {
    const wxml = read('packageLedger/pages/ledger/index/index.wxml');
    const itemTag = wxml.match(/<view class="item"[^>]*>/);
    expect(itemTag).not.toBeNull();
    expect(itemTag![0]).not.toMatch(/bindtap/);
    // 注释里写明原因，避免下一个人以为是漏做
    expect(wxml).toMatch(/R04（条目可点进「改这一笔」）\*\*本批未做\*\*/);
  });
});
