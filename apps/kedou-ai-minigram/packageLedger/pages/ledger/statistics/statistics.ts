/**
 * 统计视图页（L-3 · 300 §3.4 F3 / V7）
 *
 * GET /api/ai/ledger/summary 双 groupBy：category（类目桶）+ period（日桶 YYYY-MM-DD）。
 * period 按日桶口径（发生时刻 + tzOffsetMin 折算到日）；空桶不显示（后端只返有数据桶，前端不补 0）。
 * summary 属装饰性：失败降级为空态 + 重试（.catch），不拖垮列表/卡面主流程（规范 §2.9③）。
 */
import {
  GroupBy, CategoryChip, SummaryBucket,
  fetchSummary, loadCategories, centsToYuan,
} from '../../../../services/ledger';

const TZ = 480;
const DAY = 24 * 60 * 60 * 1000;
const LABELS: Record<string, string> = {
  food: '餐饮', transport: '交通', shopping: '购物', home: '居家', fun: '娱乐',
  medical: '医疗', edu: '教育', social: '人情', other: '其他', salary: '工资',
};

/** 统计桶展示行：SummaryBucket（service 原始桶）+ WXML 直接能渲染的标签/金额 */
interface DecoratedBucket extends SummaryBucket {
  label: string;
  amountYuan: string;
}

function decorate(buckets: SummaryBucket[], groupBy: GroupBy, cats: CategoryChip[]): DecoratedBucket[] {
  return buckets.map((b) => ({
    ...b,
    label: groupBy === 'category' ? (LABELS[b.key] || (cats.find((c) => c.code === b.key)?.label) || b.key) : b.key,
    amountYuan: centsToYuan(b.amountCents),
  }));
}

Page({
  data: {
    radiusClass: '',
    groupBy: 'category' as GroupBy,
    days: 30,
    buckets: [] as any[],
    totalYuan: '0.00',
    count: 0,
    loading: false,
    error: false,
    fromText: '',
    toText: '',
  },

  async onLoad() {
    await this.load();
  },

  onShow() {
    const app = getApp<IAppOption>();
    const cls = app.radiusClassOf ? app.radiusClassOf() : '';
    if (cls !== this.data.radiusClass) this.setData({ radiusClass: cls });
  },

  async load() {
    this.setData({ loading: true, error: false });
    const toMs = Date.now();
    const fromMs = toMs - this.data.days * DAY;
    const cats = await loadCategories('expense').catch(() => []);
    try {
      const res = await fetchSummary({ fromMs, toMs, groupBy: this.data.groupBy, tzOffsetMin: TZ });
      this.setData({
        buckets: decorate(res.buckets, this.data.groupBy, cats),
        totalYuan: centsToYuan(res.totalCents),
        count: res.count,
        fromText: new Date(fromMs + TZ * 60000).toISOString().slice(0, 10),
        toText: new Date(toMs + TZ * 60000).toISOString().slice(0, 10),
        loading: false,
        error: false,
      });
    } catch {
      // 装饰性降级：空态 + 重试，不抛不崩
      this.setData({ buckets: [], totalYuan: '0.00', count: 0, loading: false, error: true });
    }
  },

  switchGroup(e: WechatMiniprogram.BaseEvent) {
    const g = String(e.currentTarget.dataset.g) as GroupBy;
    if (g === this.data.groupBy) return;
    this.setData({ groupBy: g }, () => this.load());
  },

  setDays(e: WechatMiniprogram.BaseEvent) {
    const days = Number(e.currentTarget.dataset.days || 30);
    this.setData({ days }, () => this.load());
  },

  onRetry() {
    this.load();
  },

  goList() {
    wx.navigateTo({ url: '/packageLedger/pages/ledger/list/list' });
  },
});
