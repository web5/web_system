/**
 * 账目列表页（L-3 · 300 §3.4 F2）
 *
 * GET /api/ai/ledger/entries：默认近 30 天，按时间窗 / 类目 / 方向筛选，limit/offset 分页。
 * id 一律 string（bigint 序列化），不当 number；occurredAtMs string→number 后格式化。
 * 空态「暂无账目 + 去记一笔」；500 错误页 + 重试；401 由 request 全局兜底（login-gate）。
 */
import {
  Direction, ListItem, CategoryChip,
  listEntries, loadCategories, centsToYuan, formatPeriodDay,
} from '../../../../services/ledger';

const TZ = 480;
const DAY = 24 * 60 * 60 * 1000;
const LIMIT = 20;

/** 列表展示行：ListItem（service 原始行）+ WXML 直接能渲染的三个格式化字段 */
interface ListEntryRow extends ListItem {
  amountYuan: string;
  dayText: string;
  isExpense: boolean;
  /** D4：source 的中文展示值（未知值兜底为原值） */
  sourceText: string;
}

/**
 * D4（2026-12-11 修复）：`source` 中文映射。
 *
 * 取值域与后端一致：`migrations/0032_ledger_entries.sql:50`
 *   `source ENUM('voice','manual') NOT NULL DEFAULT 'voice'`
 * 前端提交时写死 `manual`（`services/ledger.ts:636`），原来列表直接渲染 `{{item.source}}`
 * ⇒ 真机显示英文 `manual`。
 *
 * ⚠️ 未知值**兜底显示原值**（`SOURCE_LABELS[src] || src`）：后端将来加枚举值时宁可显示英文，
 *    也不能吞成空白 —— 吞掉会让「多了一种录入方式」这件事在界面上彻底消失。
 */
const SOURCE_LABELS: Record<string, string> = {
  manual: '手动记账',
  voice: '语音记账',
};

function sourceLabel(src: string): string {
  return SOURCE_LABELS[src] || src;
}

function decorate(items: ListItem[]): ListEntryRow[] {
  return items.map((it) => ({
    ...it,
    amountYuan: centsToYuan(it.amountCents),
    dayText: formatPeriodDay(it.occurredAtMs, TZ),
    isExpense: it.direction === 'expense',
    sourceText: sourceLabel(it.source),
  }));
}

/** 近 N 天时间窗（toMs=now，fromMs=now-N*DAY，均毫秒） */
function windowDays(n: number): { fromMs: number; toMs: number } {
  const toMs = Date.now();
  return { fromMs: toMs - n * DAY, toMs };
}

Page({
  data: {
    radiusClass: '',
    items: [] as any[],
    total: 0,
    loading: false,
    error: false,
    /** 筛选：近 30 天 / 7 天；类目；方向 */
    days: 30,
    categoryCode: '',
    direction: '' as Direction | '',
    categories: [] as CategoryChip[],
    offset: 0,
    hasMore: false,
  },

  async onLoad() {
    const cats = await loadCategories('expense');
    const incomes = await loadCategories('income');
    this.setData({ categories: cats.concat(incomes) });
    await this.reload();
  },

  onShow() {
    const app = getApp<IAppOption>();
    const cls = app.radiusClassOf ? app.radiusClassOf() : '';
    if (cls !== this.data.radiusClass) this.setData({ radiusClass: cls });
  },

  /** 重置从第 0 条拉 */
  async reload() {
    this.setData({ offset: 0, error: false });
    await this.fetch(0, false);
  },

  async fetch(offset: number, append: boolean) {
    this.setData({ loading: true });
    const w = windowDays(this.data.days);
    try {
      const res = await listEntries({
        fromMs: w.fromMs,
        toMs: w.toMs,
        categoryCode: this.data.categoryCode || undefined,
        direction: (this.data.direction || undefined) as Direction | undefined,
        limit: LIMIT,
        offset,
      });
      const next = decorate(res.items);
      this.setData({
        items: append ? this.data.items.concat(next) : next,
        total: res.total,
        offset: offset + res.items.length,
        hasMore: offset + res.items.length < res.total,
        loading: false,
        error: false,
      });
    } catch {
      this.setData({ loading: false, error: true });
    }
  },

  setDays(e: WechatMiniprogram.BaseEvent) {
    const days = Number(e.currentTarget.dataset.days || 30);
    this.setData({ days }, () => this.reload());
  },

  setCategory(e: WechatMiniprogram.BaseEvent) {
    const code = String(e.currentTarget.dataset.code || '');
    this.setData({ categoryCode: this.data.categoryCode === code ? '' : code }, () => this.reload());
  },

  setDirection(e: WechatMiniprogram.BaseEvent) {
    const d = String(e.currentTarget.dataset.d || '') as Direction | '';
    this.setData({ direction: this.data.direction === d ? '' : d }, () => this.reload());
  },

  onRetry() {
    this.reload();
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) this.fetch(this.data.offset, true);
  },

  onPullDownRefresh() {
    this.reload().then(() => wx.stopPullDownRefresh());
  },

  /**
   * 空态「去记一笔」。
   *
   * R01 起 index 是**记账落点（账本首页）**、list 是二级视图 ⇒ 优先 `navigateBack` 回首页，
   * 不再 `navigateTo` 首页（那会变成 index → list → index 的双层栈，返回两次才出得去）。
   * 只有 list 是被直接打开（下面没有页）时才退化成 navigateTo。
   */
  goCard() {
    wx.navigateBack({
      delta: 1,
      fail: () => { wx.navigateTo({ url: '/packageLedger/pages/ledger/index/index' }); },
    });
  },

  goStats() {
    wx.navigateTo({ url: '/packageLedger/pages/ledger/statistics/statistics' });
  },
});
