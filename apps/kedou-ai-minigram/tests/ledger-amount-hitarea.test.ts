/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-amount-hitarea.test.ts
// 真机三缺陷（2026-12-11 19:42 真机截图）的守护用例 —— rd-debugger
//
// 三条缺陷各不相同，但守住它们的手段都是「钉住那个**数字/几何**」：
//   D-a 「没听清 / 网络断了」整页左上角 `‹` 点不动
//       → 根因不是事件绑定（closeFail 一直在、逻辑也对），而是 `.fail-back` 只给了 font-size，
//         可点区域 = 字形本身（真机实测 ≈13×16pt），`.fail-nav` 的 88rpx 行高 + 24rpx 内边距
//         全是**击空区**。守：`.fail-back` 必须有整行命中的 height/line-height，且 wxml 仍绑 closeFail。
//   D-b 账本抽屉：大字金额下半截被「支出/收入」压住
//   D-c 手输页：`0.00` 下半截被「备注（可留空）」压住
//       → 同一根因：金额是 `<input>`（原生组件，默认盒高 ≈22px 且**不随 font-size 增长**），
//         只抄了原型的 font-size、没抄 span 的行盒 ⇒ 字被自己的盒子裁掉下半截。
//         守：所有 ≥40rpx 的 `.num` 规则必须显式给 height + line-height。
//         （阈值 2026-12-11 从 56 降到 40 —— 手输页改表单式后金额字号 72rpx→40rpx，
//          旧阈值下这条扫描**扫不到金额本身**，是补漏不是放宽。）
//
// 断言口径（与本仓既定形态一致）：本包无 wxml/wxss 渲染环境 ⇒ 读源码文本断言；
// **wxss 一律先剥注释再解析规则体**，否则注释里写一句 `height:1.25em` 就能骗过守护（假守护）。
// 运行时部分复用 `ledger-fail-states.test.ts` 的 Page 捕获套路。
//
// ⚠️ `export {}` 不能删（无 import/export 的 .ts 会被 TS 当全局脚本 ⇒ 顶层重名报 TS2451）。

import * as fs from 'fs';
import * as path from 'path';

export {};

const APP = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');

/** 剥 wxss 注释：注释里的样式声明**不生效**，不剥就是假守护。 */
const stripCssComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '');

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 取某条选择器的规则体（`sel { body }`）。选择器整串精确匹配，避免 `.a .num` 命中 `.a .num.err`。 */
function ruleBody(cssRel: string, selector: string): string | null {
  const src = stripCssComments(read(cssRel));
  const re = new RegExp('(?:^|[\\n;}])\\s*' + escapeRe(selector) + '\\s*\\{([^}]*)\\}');
  const m = src.match(re);
  return m ? m[1] : null;
}

/** 取所有「选择器里含 `.num` 且声明了 font-size ≥ 阈值」的规则体。
 *
 *  🔴 `minRpx` 默认值 2026-12-11 从 **56 → 40**：这是**补漏**，不是放宽阈值。
 *     成因：手输页改「表单式」后金额字号从 72rpx 降到 40rpx（原型 `#manualAmt` 是 20px 级），
 *     40 < 56 ⇒ 即使类名还叫 `.num`，反过拟合扫描也**扫不到金额那一条**（静默漏网，比红更危险）。
 *     降到 40 之后 `.f-inp .num`（40rpx）进入扫描面；`index.wxss` 现有两条不受影响
 *     （`.amount-in .num` 84rpx 有盒高；`.amount-in .num.err` 无 font-size，不入表）。 */
function bigNumRules(cssRel: string, minRpx = 40): Array<{ sel: string; body: string; size: number }> {
  const src = stripCssComments(read(cssRel));
  const out: Array<{ sel: string; body: string; size: number }> = [];
  const re = /([^{}\n;]+)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const sel = m[1].trim();
    const body = m[2];
    if (!/\.num\b/.test(sel)) continue;
    const fs_ = body.match(/font-size\s*:\s*(\d+)rpx/);
    if (!fs_) continue;
    const size = Number(fs_[1]);
    if (size >= minRpx) out.push({ sel, body, size });
  }
  return out;
}

/** 盒高是否真的「够高」：height 存在，且 ≥ font-size 的 1.1 倍（em 倍率或 rpx 绝对值都认）。
 *
 *  🔴 `height` 必须**整词**匹配（2026-12-11 补漏，做 V14-M1 变异时发现的假绿）：
 *     旧写法 `/height\s*:/` 会把 `line-height: 88rpx` 里的 `height:` 一起命中 ⇒
 *     把 `.f-inp .num` 的 `height` 删掉、只留 `line-height`，这条判定**照样通过**（假绿）。
 *     加 `(?:^|[;\s])` 前缀后 `line-height:` 不再冒充 `height:`。 */
function boxHeightOk(body: string, fontSizeRpx: number): boolean {
  const h = body.match(/(?:^|[;\s])height\s*:\s*([\d.]+)\s*(em|rpx|px)/);
  if (!h) return false;
  const val = Number(h[1]);
  const unit = h[2];
  if (!(val > 0)) return false;
  if (unit === 'em') return val >= 1.1;
  // px 与 rpx 混算没有意义，这里只判「明显够高」的下界：1.1 × 字号的 px 近似（rpx≈0.5px 侧偏保守）
  return unit === 'rpx' ? val >= fontSizeRpx * 1.1 : val >= fontSizeRpx * 0.55;
}

/** 命中区高度是否够（rpx 数值比较；`.fail-nav` 行高 88rpx 是锚点）。 */
function hitHeightRpx(body: string): number | null {
  const h = body.match(/height\s*:\s*(\d+)rpx/);
  const lh = body.match(/line-height\s*:\s*(\d+)rpx/);
  if (!h || !lh) return null;
  return Math.min(Number(h[1]), Number(lh[1]));
}

/**
 * 取规则体里的「左内边距」数值（rpx）。
 * 支持 `padding-left` 与 `padding` 简写（1/2/3/4 值）；取不到返回 0。
 * 为什么要判这个：改前 `.fail-back` 是 `padding: 0 16rpx 0 0`（左 0）⇒
 * 屏幕最左边那条（用户最自然的「点左上角」落点）落在 `.fail-nav` 的内边距上，没有 handler。
 */
function paddingLeftRpx(body: string): number {
  const explicit = body.match(/padding-left\s*:\s*(-?[\d.]+)\s*rpx/);
  if (explicit) return Number(explicit[1]);
  const pad = body.match(/padding\s*:\s*([^;]+);/);
  if (!pad) return 0;
  const parts = pad[1].trim().split(/\s+/);
  const pick = parts.length >= 4 ? parts[3] : parts.length === 3 ? parts[2] : parts.length === 2 ? parts[1] : parts[0];
  const m = pick.match(/(-?[\d.]+)\s*(rpx|px)/);
  if (!m) return 0;
  return Number(m[1]) * (m[2] === 'px' ? 2 : 1);
}

// ── 运行时环境（与 ledger-fail-states.test.ts 同款 mock） ──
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

beforeEach(() => {
  jest.resetModules();
  capturedPage = null;
  (global as any).Page = (cfg: any) => { capturedPage = cfg; };
  (global as any).wx = {
    showToast: jest.fn(),
    showModal: jest.fn(),
    navigateTo: jest.fn(),
    navigateBack: jest.fn(),
    showLoading: jest.fn(),
    hideLoading: jest.fn(),
  };
  require('../packageLedger/pages/ledger/index/index.ts');
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  delete (global as any).Page;
  delete (global as any).wx;
});

const INDEX_CSS = 'packageLedger/pages/ledger/index/index.wxss';
const INDEX_WXML = 'packageLedger/pages/ledger/index/index.wxml';
const MANUAL_CSS = 'packageLedger/pages/ledger/manual/manual.wxss';
const MANUAL_WXML = 'packageLedger/pages/ledger/manual/manual.wxml';

const stripWxmlComments = (src: string): string => src.replace(/<!--[\s\S]*?-->/g, '');
const readWxmlLive = (rel: string): string => stripWxmlComments(read(rel));

// ═══════════════════════════════════════════════════════════════
// D-b / D-c · 大号金额 input 必须有显式盒高
// ═══════════════════════════════════════════════════════════════
describe('D-b/D-c · 大号金额 `<input>` 必须显式给 height + line-height', () => {
  it('账本抽屉 `.amount-in .num` 有盒高，且不低于字号的 1.1 倍', () => {
    const body = ruleBody(INDEX_CSS, '.amount-in .num');
    expect(body).not.toBeNull();
    expect(body as string).toMatch(/height\s*:/);
    expect(body as string).toMatch(/line-height\s*:/);
    expect(boxHeightOk(body as string, 84)).toBe(true);
  });

  it('手输页 `.f-inp .num` 有盒高，且不低于字号的 1.1 倍', () => {
    // 2026-12-11 改「表单式」：金额从「72rpx 主角位」变成「40rpx 表单框里的一格」，
    // 选择器随结构从 `.f-amount .num` 改成 `.f-inp .num`，字号实参 72 → 40。
    // 原意图一字不变：钉的是**金额那一条规则**（不是「任意规则里有 height 就行」）。
    const body = ruleBody(MANUAL_CSS, '.f-inp .num');
    expect(body).not.toBeNull();
    // 整词匹配（`(?:^|[;\s])`）—— 见 boxHeightOk 上方注释：不许让 `line-height:` 冒充 `height:`
    expect(body as string).toMatch(/(?:^|[;\s])height\s*:/);
    expect(body as string).toMatch(/(?:^|[;\s])line-height\s*:/);
    expect(boxHeightOk(body as string, 40)).toBe(true);
  });

  it('多笔卡 `.m-a`（36rpx）同根因：有盒高，且节点确实是 `<input>`（L-R1 销号）', () => {
    // 为什么这条必须单独写：36rpx < bigNumRules 的 56rpx 阈值，反过拟合扫描**扫不到它**。
    // 它的形态与 `.amount-in .num` 完全一致 —— `<input>` 原生组件默认盒高恒 ≈22px、不随字号增长，
    // 36rpx = 屏宽×0.048px ⇒ 屏宽 ≳458px CSS 时字号突破 22px 被盒底裁掉（窄屏 18.7/21.1px 塞得进，故当时未报）。
    // 所以「有没有盒高」必须和「它还是不是 input」一起钉：若哪天换成 `<text>`，本判据失效，这条会红提醒重判。
    const body = ruleBody(INDEX_CSS, '.m-a');
    expect(body).not.toBeNull();
    expect(body as string).toMatch(/height\s*:\s*1\.25em/);
    expect(body as string).toMatch(/line-height\s*:\s*1\.25em/);
    expect(boxHeightOk(body as string, 36)).toBe(true);
    // 结构依据：`.m-a` 是原生 input（不是行盒随字号长的 text/view），这是它需要显式盒高的前提
    expect(readWxmlLive(INDEX_WXML)).toMatch(/<input[\s\S]{0,40}class="m-a"/);
  });

  it('反过拟合：全仓所有 ≥40rpx 的 `.num` 规则都满足（新增大号金额不许漏）', () => {
    const files = [INDEX_CSS, MANUAL_CSS];
    const bad: string[] = [];
    for (const f of files) {
      for (const r of bigNumRules(f)) {
        if (!boxHeightOk(r.body, r.size)) bad.push(`${f} → ${r.sel} (font-size:${r.size}rpx)`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('金额节点确实还是 `<input class="num …"`（换成别的节点，下面这套判定就失效了）', () => {
    expect(readWxmlLive(INDEX_WXML)).toMatch(/<input[\s\S]{0,80}class="num\b/);
    expect(readWxmlLive(MANUAL_WXML)).toMatch(/<input[\s\S]{0,80}class="num\b/);
  });

  it('规则必须是「活的」：把真规则注释掉、只在注释里留一句 height 要红（ruleBody 已剥注释）', () => {
    // 上面两条走的是剥注释后的解析；万一有人把 ruleBody 改成不剥注释，
    // 这条会立刻暴露（注释掉的规则文本在、但 stripCssComments 之后取不到）。
    // 🔴 `height` 前必须允许「行首或分号」（`(?:[^}]*;\s*)?`）：否则 `line-height:` 会冒充 `height:`
    //    （2026-12-11 补漏，V14-M1 变异时实测出的假绿，同 boxHeightOk）。
    const src = stripCssComments(read(INDEX_CSS));
    expect(src).toMatch(/\.amount-in \.num\s*\{\s*(?:[^}]*;\s*)?height\s*:/);
    const srcM = stripCssComments(read(MANUAL_CSS));
    expect(srcM).toMatch(/\.f-inp \.num\s*\{\s*(?:[^}]*;\s*)?height\s*:/);
  });
});

// ═══════════════════════════════════════════════════════════════
// D-a · 失败整页的 ‹ 必须点得到
// ═══════════════════════════════════════════════════════════════
describe('D-a · 「没听清」整页 `‹` 的命中区 = 整行，不是字形', () => {
  it('`.fail-back` 有整行命中区（height/line-height ≥ 80rpx，锚点 = `.fail-nav` 的 88rpx）', () => {
    const body = ruleBody(INDEX_CSS, '.fail-back');
    expect(body).not.toBeNull();
    const h = hitHeightRpx(body as string);
    expect(h).not.toBeNull();
    expect(h as number).toBeGreaterThanOrEqual(80);
  });

  it('左侧击空区被覆盖：`.fail-back` 的左内边距必须 > 0（改前是 `padding:0 16rpx 0 0`，左侧 0 ⇒ 屏边那一片点不到）', () => {
    const body = ruleBody(INDEX_CSS, '.fail-back') as string;
    expect(paddingLeftRpx(body)).toBeGreaterThan(0);
  });

  it('`.fail-back` 仍绑着 closeFail（改名 / 换 handler 要红）', () => {
    expect(readWxmlLive(INDEX_WXML)).toMatch(/class="fail-back"[^>]*catchtap="closeFail"/);
  });

  it('对照：`.s3-back` 命中区仍 ≥80rpx；手输页的 `.m-back` 已随 A-1 删除，不许偷偷加回来', () => {
    // A-1（2026-12-11 拍板）：手输页页内 ‹ 返回已删 —— 真页面栈里原生导航栏箭头就是返回，
    // 页内那颗与它功能逐字重复（加回来 = 双返回，用户会点错那颗 44rpx 的）。
    // 原意图「返回钮的命中区别被顺手改小」⇒ 拆成**双面断言**，两面都必须成立：
    //   ① `.s3-back`（首页识别失败整页那颗，仍在）命中区仍要 ≥80rpx —— 原判据逐字保留；
    //   ② 手输页那半改成负向：节点与样式规则都不许回来。
    expect(hitHeightRpx(ruleBody(INDEX_CSS, '.s3-back') as string)).toBeGreaterThanOrEqual(80);
    expect(readWxmlLive(MANUAL_WXML)).not.toMatch(/class="m-back"/);
    expect(stripCssComments(read(MANUAL_CSS))).not.toMatch(/\.m-back\s*\{/);
  });
});

// ═══════════════════════════════════════════════════════════════
// A-1 · 「正在识别」屏的 `‹` 改成显式文字按钮「× 取消」（2026-12-11 用户拍板；同日二改 U+2715 → U+00D7）
// ═══════════════════════════════════════════════════════════════
//
// 原始意图（防呆目标）：这颗在 S3 全屏覆盖态的左上角，handler 是 `abortRecognize`
// （放弃这次识别 ⇒ toast「已取消，这句没记」）—— **它的语义是取消，不是返回**；
// 但它长成 44rpx 的 `‹` 箭头 ⇒ 用户观感里「一个页面有两个返回」，且点错的代价是丢一句已录的话。
// 判据三条，缺一条就红：
//   ① 不再长得像返回：`.s3-back` 的**可见文本**里不许有箭头字形（`‹` / `〈` / `<`）；
//   ② 语义写在脸上：可见文本里有「取消」二字；
//   ③ 行为没变：`catchtap="abortRecognize"` 仍在（改文案最容易顺手把 handler 换掉或漏掉）。
// 另加两条形态守护：字号必须 ≤32rpx（44rpx 装不下 4 个字，会压居中标题）、命中区 ≥88rpx（已由 D-a 对照守住）。
describe('A-1 · S3「正在识别」屏 `‹` → 「× 取消」文字按钮', () => {
  /** 取 `.s3-back` 那一个标签的「开标签」与「可见文本」（已剥 wxml 注释）。 */
  function s3BackParts(): { open: string; inner: string } {
    const wxml = readWxmlLive(INDEX_WXML);
    const m = wxml.match(/<[a-z-]+[^>]*class="s3-back"[^>]*>([\s\S]*?)<\/[a-z-]+>/);
    expect(m).not.toBeNull();
    return { open: m![0].slice(0, m![0].indexOf('>') + 1), inner: m![1] };
  }

  it('① + ③ 不再有 `‹` 箭头字形，且仍绑着 abortRecognize（改回箭头 / 换 handler 都要红）', () => {
    const { open, inner } = s3BackParts();
    // ① 可见文本里不许出现箭头字形（开标签里的 `<` 不算，只查 inner）
    expect(inner).not.toMatch(/[‹〈＜<]/);
    // ③ handler 未变
    expect(open).toMatch(/catchtap="abortRecognize"/);
  });

  it('② 语义写在脸上：可见文本里有「取消」，无障碍标签仍是「取消这次识别」', () => {
    const { open, inner } = s3BackParts();
    expect(inner).toContain('取消');
    expect(open).toMatch(/aria-label="取消这次识别"/);
  });

  it('形态：字号 ≤32rpx（44rpx 装不下 4 个字，会压居中标题），命中区仍 88rpx 整行', () => {
    const body = ruleBody(INDEX_CSS, '.s3-back') as string;
    expect(body).not.toBeNull();
    const fs_ = body.match(/font-size\s*:\s*(\d+)rpx/);
    expect(fs_).not.toBeNull();
    expect(Number(fs_![1])).toBeLessThanOrEqual(32);
    // 命中区 ≥88rpx（44pt）：改文字后不许被顺手改小
    expect(hitHeightRpx(body)).toBeGreaterThanOrEqual(88);
  });

  it('④ 字形必须是 U+00D7（GB2312/GBK 内 ⇒ 任何中文字体必有字形），不许退回杂项符号区的叉', () => {
    const { inner } = s3BackParts();
    // 正向锁：乘号 U+00D7 必须在（前三条断言守不住「U+00D7 被改回 U+2715」——两者都不含箭头字形）
    expect(inner).toContain('\u00D7');
    // 负向锁：U+2715 / U+2716 / U+2717 一个都不许回来（部分 Android 中文 ROM 缺字形 ⇒ 豆腐块）
    expect(inner).not.toMatch(/[\u2715\u2716\u2717]/);
  });
});

describe('D-a · `closeFail` 逻辑侧无 bug（点击真触发时一定能关掉整页）', () => {
  it('wxml 上绑的 handler 名，在 Page 上真的存在（绑到不存在的名字 = 点了没反应）', () => {
    const wxml = readWxmlLive(INDEX_WXML);
    const names = [...wxml.matchAll(/(?:catch|bind)tap="([A-Za-z_$][\w$]*)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    const missing = [...new Set(names)].filter((n) => typeof capturedPage[n] !== 'function');
    expect(missing).toEqual([]);
  });

  it('openFail → failOpen=true；closeFail → failOpen=false（就是 `‹` 该做的事）', () => {
    const page = makePage();
    page.openFail('unclear', '嗯。', 1);
    expect(page.data.failOpen).toBe(true);
    page.closeFail();
    expect(page.data.failOpen).toBe(false);
  });

  it('closeFail 只收整页态，不误动别的出口（unavailableOpen 保持原样）', () => {
    const page = makePage();
    page.openFail('unclear', '', 0);
    page.setData({ unavailableOpen: false });
    page.closeFail();
    expect(page.data.failOpen).toBe(false);
    expect(page.data.unavailableOpen).toBe(false);
  });
});
