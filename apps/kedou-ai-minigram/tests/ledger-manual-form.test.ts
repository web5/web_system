/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-manual-form.test.ts
// 手输页「表单式」版式守护（2026-12-11 改版新增 · 方案 §4.5 的 N2 / N3）
//
// 为什么单独一个套件：这两条钉的是**版式几何**，与 `ledger-amount-hitarea.test.ts` 的
// 「金额盒高 ≥1.1× 字号」同属 D-c 家族但失效模式不同 ——
//   N3 失效 = 输入壳写死 height ⇒ 可用内高比 `<input>` 少 2rpx ⇒ 溢出（新几何坑，原型没有）；
//   N2 失效 = 分类退回横滑 / chip 尺寸改用 px ⇒ 「9 颗 5+4 两行」随屏宽塌成三行或挤成一坨。
//
// 断言口径与既有套件一致：本包无 wxml/wxss 渲染环境 ⇒ 读源码文本断言；
// **wxss 一律先剥注释再解析规则体**，否则注释里写一句 `height:88rpx` 就能骗过守护（假守护）。
//
// ⚠️ `export {}` 不能删（无 import/export 的 .ts 会被 TS 当全局脚本 ⇒ 顶层重名报 TS2451）。

import * as fs from 'fs';
import * as path from 'path';

export {};

const APP = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');

/** 剥 wxss 注释：注释里的声明**不生效**，不剥就是假守护。 */
const stripCssComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '');
/** 剥 wxml 注释：被注释包住的节点不渲染（本仓吃过「注释包住节点、正则照样命中」的假绿）。 */
const stripWxmlComments = (src: string): string => src.replace(/<!--[\s\S]*?-->/g, '');
const readWxmlLive = (rel: string): string => stripWxmlComments(read(rel));

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 取某条选择器的规则体（`sel { body }`）。选择器整串精确匹配，避免 `.a .num` 命中 `.a .num.err`。 */
function ruleBody(cssRel: string, selector: string): string | null {
  const src = stripCssComments(read(cssRel));
  const re = new RegExp('(?:^|[\\n;}])\\s*' + escapeRe(selector) + '\\s*\\{([^}]*)\\}');
  const m = src.match(re);
  return m ? m[1] : null;
}

/**
 * 取规则体里的**水平**内边距（rpx）。`padding` 简写按 CSS 规则取值：
 * 1 值 = 四边；2 值 = 上下/左右；3 值 = 上/左右/下；4 值 = 上/右/下/左。取左右里较大的那个。
 * 取不到 / 含 px 量纲 ⇒ 返回 null（量纲问题交给专门那条断言报，不在这里混着判）。
 */
function paddingXRpx(body: string): number | null {
  const shorthand = body.match(/(?:^|[;\s])padding\s*:([^;]+)/);
  if (shorthand) {
    const parts = shorthand[1].trim().split(/\s+/).filter((p) => p && p !== 'calc(32rpx');
    // 3 值里第 3 个可能带 calc(...env()) ⇒ 只取第 2 个（水平），不看第 3 个
    const pickIdx = parts.length >= 3 ? 1 : parts.length === 2 ? 1 : 0;
    const pick = parts[pickIdx];
    if (!pick) return null;
    if (/\d(?![\d.]*rpx)\s*px/.test(pick.replace(/rpx/g, ' R'))) return null;
    const m = pick.match(/^(-?[\d.]+)\s*rpx$/);
    return m ? Number(m[1]) : null;
  }
  const l = body.match(/padding-left\s*:\s*(-?[\d.]+)\s*rpx/);
  const r = body.match(/padding-right\s*:\s*(-?[\d.]+)\s*rpx/);
  if (l || r) return Math.max(Number(l ? l[1] : 0), Number(r ? r[1] : 0));
  return 0;
}

/** 取 `font-size` 的 rpx 数值（取不到返回 null）。 */
function fontSizeRpx(body: string): number | null {
  const m = body.match(/font-size\s*:\s*([\d.]+)\s*rpx/);
  return m ? Number(m[1]) : null;
}

/** 取 `border` 简写里的宽度（rpx）；没有 border 声明返回 0。 */
function borderRpx(body: string): number {
  const m = body.match(/(?:^|[;\s])border\s*:\s*([\d.]+)\s*rpx/);
  return m ? Number(m[1]) : 0;
}

const MANUAL_CSS = 'packageLedger/pages/ledger/manual/manual.wxss';
const MANUAL_WXML = 'packageLedger/pages/ledger/manual/manual.wxml';

// ═══════════════════════════════════════════════════════════════
// N3 · 输入壳 `.f-inp` 只许 min-height，不许写死 height
// ═══════════════════════════════════════════════════════════════
describe('N3 · 输入壳 `.f-inp` 只许 min-height（写死 height 会让内高比 `<input>` 少 2rpx）', () => {
  it('`.f-inp` 有 min-height ≥ 90rpx（= 里面 `<input>` 的 88rpx + 2×1rpx 边框）', () => {
    // 来由（方案 R1 的「新几何风险」，原型没有这个坑）：
    // `.f-inp` 是 box-sizing:border-box 的 1rpx 边框壳。若给它写 height:88rpx，
    // 可用内高 = 88 − 2×1 = 86rpx，而里面的 `<input>` 要 88rpx ⇒ **溢出 2rpx** 被裁。
    // 用 min-height:90rpx（88 + 2×1）+ align-items:center 才是正解。
    const body = ruleBody(MANUAL_CSS, '.f-inp');
    expect(body).not.toBeNull();
    const minH = (body as string).match(/min-height\s*:\s*([\d.]+)\s*rpx/);
    expect(minH).not.toBeNull();
    expect(Number((minH as RegExpMatchArray)[1])).toBeGreaterThanOrEqual(90);
  });

  it('`.f-inp` 规则体里**没有** height 声明（有 = 上面那个 86rpx < 88rpx 的溢出坑复活）', () => {
    const body = ruleBody(MANUAL_CSS, '.f-inp') as string;
    // 逐条声明里找 height（`min-height` 不算：前面有 min- 前缀）
    expect(body).not.toMatch(/(?:^|[;\s])height\s*:/);
    expect(body).toMatch(/align-items\s*:\s*center/);
  });

  it('`.f-inp` 带 box-sizing:border-box（否则上面「88+2×1」的算法不成立）', () => {
    const body = ruleBody(MANUAL_CSS, '.f-inp') as string;
    expect(body).toMatch(/box-sizing\s*:\s*border-box/);
  });
});

// ═══════════════════════════════════════════════════════════════
// N2 · 分类 chip 必须换行两行，不许退回横滑（原型 `#p-lg .chips{flex-wrap:wrap}`）
// ═══════════════════════════════════════════════════════════════
describe('N2 · 分类 chip 换行铺开两行（横滑 / px 量纲 / 写死颗数 都要红）', () => {
  it('wxml 的分类容器不再是 `<scroll-view>`，且没有 `scroll-x`', () => {
    // 改前是 `<scroll-view class="chips" scroll-x>`（横滑单行）；表单式要的是「换行铺满」。
    // 剥注释后再判：把 scroll-view 用注释包住不算通过（节点不渲染，但依赖它的横滑也确实是死了）。
    const live = readWxmlLive(MANUAL_WXML);
    expect(live).not.toMatch(/<scroll-view/);
    expect(live).not.toMatch(/scroll-x/);
  });

  it('`.chips` 是 `flex-wrap: wrap` 且全文件没有 `nowrap`（nowrap 会把 9 颗挤成一行溢出卡片）', () => {
    const body = ruleBody(MANUAL_CSS, '.chips');
    expect(body).not.toBeNull();
    expect(body as string).toMatch(/display\s*:\s*flex/);
    expect(body as string).toMatch(/flex-wrap\s*:\s*wrap/);
    // 改前的 `.chips{flex:1;white-space:nowrap}` 是横滑版的残留，两种 nowrap 都不许回来
    expect(stripCssComments(read(MANUAL_CSS))).not.toMatch(/nowrap/);
  });

  it('chip 的尺寸全用 rpx（只要有一个声明用了 px，「5+4 两行」就会随屏宽塌掉）', () => {
    // 方案 R3 的破法只有两种：chip 宽度改 px，或水平 padding 加大到 >44rpx。
    // 这条管前者：`.chip` 声明里任何 px（非 rpx）量纲都红。
    const body = ruleBody(MANUAL_CSS, '.chip') as string;
    const withoutRpx = body.replace(/rpx/g, ' R');
    expect(withoutRpx).not.toMatch(/\d\s*px/);
    // 触控：min-height 88rpx = 44px@375（原型自身只有 ≈37.5px、真机改前 26.4px，都不达标）
    const minH = body.match(/min-height\s*:\s*([\d.]+)\s*rpx/);
    expect(minH).not.toBeNull();
    expect(Number((minH as RegExpMatchArray)[1])).toBeGreaterThanOrEqual(88);
  });

  it('分类颗数由 data 决定：`wx:for="{{chips}}"` 仍在，且不许 `wx:for="{{9}}"` / 硬编码 9 个 chip', () => {
    // 方案 R4 的唯一坑：原型是静态 9 颗 demo，真机收入方向只有 1 颗（工资）。
    // 写死 9 颗 ⇒ 收入态会渲染出支出类目（直接错数据），不是观感问题。
    const live = readWxmlLive(MANUAL_WXML);
    expect(live).toMatch(/wx:for="\{\{chips\}\}"/);
    expect(live).not.toMatch(/wx:for="\{\{9\}\}"/);
    // 分类区里的 chip 节点数（class="chip …" 且 data-code 的）恰为 1 个模板节点 + 时间候选 1 个
    const chipNodes = live.match(/<text class="chip[^>]*data-code=/g) || [];
    expect(chipNodes.length).toBe(1);
  });

  it('几何：5 颗 chip + 4 gap ≤ 卡片内容宽，且第 6 颗放不下（= 恒 5 颗/行，与屏宽无关）', () => {
    // 全 rpx 布局与屏宽同比缩放 ⇒ 行容量天然与屏宽无关（方案 R3 的订正结论）。
    // 卡片内容宽 = 750 − 2×`.page` 水平 padding − 2×`.card` 水平 padding − 2×`.card` 边框。
    const pageBody = ruleBody(MANUAL_CSS, '.page') as string;
    const cardBody = ruleBody(MANUAL_CSS, '.card') as string;
    const chipsBody = ruleBody(MANUAL_CSS, '.chips') as string;
    const chipBody = ruleBody(MANUAL_CSS, '.chip') as string;

    const content = 750 - 2 * (paddingXRpx(pageBody) as number) - 2 * (paddingXRpx(cardBody) as number) - 2 * borderRpx(cardBody);
    expect(content).toBeGreaterThan(0);

    // 分类标签在 `services/ledger.ts: CATEGORY_LABELS` 全是 2 字（餐饮/交通/…/工资）
    const CHIP_CHARS = 2;
    const chipW = CHIP_CHARS * (fontSizeRpx(chipBody) as number) + 2 * (paddingXRpx(chipBody) as number) + 2 * borderRpx(chipBody);
    const gap = Number((chipsBody.match(/gap\s*:\s*([\d.]+)\s*rpx/) as RegExpMatchArray)[1]);

    // 5 颗/行放得下（余量留给取整误差）
    expect(5 * chipW + 4 * gap).toBeLessThanOrEqual(content);
    // 6 颗/行放不下 —— 这条破了就说明 chip 变窄了，「5+4」不再是既有布局
    expect(6 * chipW + 5 * gap).toBeGreaterThan(content);
  });
});
