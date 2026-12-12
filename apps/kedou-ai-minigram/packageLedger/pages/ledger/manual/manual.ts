/**
 * 手输记一笔（R26 五字段表单 · **Q6 起独立成页**，2026-12-11）
 *
 * 为什么单独一页（Q6 拍板，差异清单 E1 / Q6）：
 *   改前手输是账本首页的**同页 mode 状态切换**（`setData({ mode: 'manual' })`），页面栈始终 1 层
 *   ⇒ 点页内 ‹ 能回首页，但**系统侧滑 / 安卓物理返回键会直接退出整个记账页回发现页**。
 *   改成真页面后返回链自然成为 manual → ledger → 发现页。
 *
 * 🔴 硬约束「S2/S3 不新增页面栈」**没有被破**，本页与录音零耦合：
 *   那条约束的本意是**保录音浮层**（录音中手指按住的东西不能被一次 navigateTo 打断；
 *   `services/asr.ts` 是模块级单例，跳页即 teardown）。录音/识别仍在账本首页同页覆盖。
 *   手输是整页表单，不受该约束约束 —— 这个区分写在账本首页 `index.ts` 的 data 注释里。
 *
 * 继承账本首页的四件事（一处不少）：
 *   ① 登录门：`login-gate` 整页墙（与首页同款文案）；
 *   ② 未登录零接口请求：`onLoad` 先判 `loggedInNow()`，未登录只用 `CATEGORY_FALLBACK` 常量快照；
 *   ③ 提交链路：**同一个** `buildCreateEntryDto` + `submitSingle`（契约一字不改）；
 *   ④ 失败文案口径：`failTip()` 与首页逐字相同（未登录 / 4010 / 网络 / 批失败 / 兜底）。
 *   另：时间行用同一套 `DATE_PRESETS` + `localDayMs`（落库值是**点选那天 0 点**）。
 */
import {
  Direction, CategoryChip, loadCategories, submitSingle, buildCreateEntryDto, CATEGORY_FALLBACK,
} from '../../../../services/ledger';
import { getToken, isLoggedOut, ERR_NOT_LOGGED_IN } from '../../../../utils/request';

/**
 * 登录态判据（D2）：表达式与 `services/auth.isLoggedIn()` **同式**。
 * ⚠️ 这里同样不 import `services/auth`：两个账本套件对 `utils/request` 用了部分形状的 mock，
 *   auth.ts 模块级会执行 `setLoginEnsurer(...)` ⇒ 一 import 就整组挂（与业务无关）。
 */
function loggedInNow(): boolean {
  return !!getToken() && !isLoggedOut();
}

const TZ = 480;
/** 备注上限（与后端 `LEDGER_FIELD_MAX.note` 同值 30；原型 S6 `:880` `data-maxlen="30"`） */
const NOTE_MAX = 30;
/** R28 时间快选（与确认卡的 R15 日期候选同一套语义） */
const DATE_PRESETS: Array<{ label: string; offsetDays: number }> = [
  { label: '今天', offsetDays: 0 },
  { label: '昨天', offsetDays: 1 },
  { label: '前天', offsetDays: 2 },
];

/**
 * R15/R28：本地某天 0 点的 UTC 毫秒（tz 按分钟）。
 * `offsetDays=0` 今天、1 昨天、2 前天 —— 落库值是**点选那天的 0 点**，不是「现在」。
 * ⚠️ 与 `index.ts` 里同名函数逐行一致；两处都必须在同一天做了夏令时/时区偏移的重算，
 *   改一处必须改另一处（本批刻意不抽公共文件：抽了要动 services 层，超出本批范围）。
 */
function localDayMs(offsetDays: number, tz: number): number {
  const shifted = Date.now() + tz * 60000;
  const dayIdx = Math.floor(shifted / 86400000);
  return (dayIdx - offsetDays) * 86400000 - tz * 60000;
}

/** 失败对象的最小形状（LedgerApiError / 普通 Error / 网络 fail 都可能，字段一律可选） */
interface FailureLike {
  code?: number | string;
  failedIndexes?: unknown;
}

function asFailure(e: unknown): FailureLike {
  return (e && typeof e === 'object' ? e : {}) as FailureLike;
}

Page({
  data: {
    radiusClass: '',
    /** D2 登录门：false 时整页只渲染登录引导卡（login-gate 铺满覆盖） */
    loggedIn: true,

    // ── R26：手输五字段（金额 / 备注 / 类型 / 分类 / 时间）──
    form: {
      amountInput: '',
      amountCents: null as number | null,
      amountErr: false,
      direction: 'expense' as Direction,
      categoryCode: '',
      noteText: '',
      /** 0 今天 / 1 昨天 / 2 前天 */
      dateOffset: 0,
      dateText: '今天',
    },
    /** R28：时间候选是否展开 */
    formDatePick: false,
    /** 金额合法（> 0）才可提交 */
    formCanSubmit: false,
    /** 分类 chips（按方向过滤） */
    chips: [] as CategoryChip[],
    /** 当前方向（切类型要换 chips） */
    direction: 'expense' as Direction,
    /** 时间候选（今天/昨天/前天） */
    datePresets: DATE_PRESETS,

    /** 提交中（防连点；按钮文案「记上中…」） */
    recognizing: false,
    /** 失败提示（复用首页同一套文案口径） */
    tip: '',
  },

  /**
   * 进页初始化。
   * 🔴 硬约束②：未登录**零接口请求** —— 不调 `loadCategories`（那是真请求），
   *   直接用 `CATEGORY_FALLBACK` 常量快照；登录后 `onLogged` 再补拉服务端字典。
   */
  onLoad() {
    if (loggedInNow()) {
      void this.initChips('expense');
    } else {
      const chips = CATEGORY_FALLBACK.filter((c) => c.direction === 'expense');
      this.setData({
        chips,
        // 登录墙盖住表单时也保持「分类有默认值」，登录后不会出现「分类未选」的死状态
        form: { ...this.data.form, categoryCode: chips.length ? chips[0].code : '' },
      });
    }
  },

  onShow() {
    const app = getApp<IAppOption>();
    const cls = app.radiusClassOf ? app.radiusClassOf() : '';
    if (cls !== this.data.radiusClass) this.setData({ radiusClass: cls });

    // 登录门前置：每次都重判（可能在别的页退出登录 / 刚登录完返回）
    const loggedIn = loggedInNow();
    if (loggedIn !== this.data.loggedIn) this.setData({ loggedIn });
  },

  /**
   * 登录墙回信（login-gate 的 `bind:logged`）：收起登录墙 + 补拉字典 + 预选第一个分类。
   * 幂等，重复调用无副作用。
   */
  onLogged() {
    this.setData({ loggedIn: true });
    void this.initChips(this.data.form.direction);
  },

  /** 取字典（失败回退快照，不抛）并预选第一个分类 —— 表单不该有「分类未选」的死状态 */
  async initChips(direction: Direction) {
    const chips = await loadCategories(direction);
    this.setData({ chips, direction });
    const f = this.data.form;
    if (!f.categoryCode && chips.length) {
      this.setData({ form: { ...f, categoryCode: chips[0].code } });
    }
  },

  // A-1（2026-12-11 拍板）：页内 ‹ 的返回 handler 已删（真页面栈的原生箭头就是返回，功能逐字重复）。

  /** 金额：与确认卡同一套校验口径（0 / 空 / 非法 ⇒ 描红 + 不可提交），但不回填 `0.00` */
  formAmount(e: WechatMiniprogram.Input) {
    const yuan = String(e.detail.value || '').trim();
    const valid = /^\d+(\.\d{1,2})?$/.test(yuan);
    const cents = valid ? Math.round(Number(yuan) * 100) : null;
    const ok = cents != null && cents > 0;
    this.setData({
      form: { ...this.data.form, amountInput: yuan, amountCents: ok ? cents : null, amountErr: !ok },
      formCanSubmit: ok,
    });
  },

  /** 备注（可留空，≤30 字；空串是合法值，不设错误态） */
  formNote(e: WechatMiniprogram.Input) {
    const noteText = String(e.detail.value || '').slice(0, NOTE_MAX);
    this.setData({ form: { ...this.data.form, noteText } });
  },

  /** 类型 seg：支出 / 收入（切方向要换 chips，且清掉已选分类） */
  formDirection(e: WechatMiniprogram.BaseEvent) {
    const d = String(e.currentTarget.dataset.d) as Direction;
    if (d === this.data.form.direction) return;
    this.setData({ form: { ...this.data.form, direction: d, categoryCode: '' } });
    void this.initChips(d);
  },

  formCategory(e: WechatMiniprogram.BaseEvent) {
    const code = String(e.currentTarget.dataset.code || '');
    this.setData({ form: { ...this.data.form, categoryCode: code } });
  },

  /** R28：时间行展开/收起候选 */
  toggleFormDate() {
    this.setData({ formDatePick: !this.data.formDatePick });
  },

  /** R28：选时间（今天/昨天/前天）—— 落库值是**点选那天 0 点** */
  formDate(e: WechatMiniprogram.BaseEvent) {
    const offset = Number(e.currentTarget.dataset.offset || 0);
    const preset = DATE_PRESETS.find((p) => p.offsetDays === offset) || DATE_PRESETS[0];
    this.setData({ form: { ...this.data.form, dateOffset: offset, dateText: preset.label }, formDatePick: false });
  },

  /**
   * R26：提交 —— 走**同一个** `buildCreateEntryDto` + `submitSingle`，
   * 提交契约一字不改（`direction` / `amountCents` / `occurredAtMs` 三个必填一个不少）。
   *
   * 原型 S6 是**直接提交**（`:910` 记上了）：用户自己填的，再让他确认一遍是多余一步。
   * Q6 起成功后 `navigateBack` 回账本首页；首页 `onShow` 会重拉账本，新账立刻可见。
   */
  async manualSubmit() {
    const f = this.data.form;
    if (!this.data.formCanSubmit || f.amountCents == null || f.amountCents <= 0) {
      this.setData({ form: { ...f, amountErr: true }, tip: '金额要大于 0' });
      return;
    }
    if (this.data.recognizing) return; // 防连点重复落库
    this.setData({ recognizing: true, tip: '' });
    try {
      const dto = buildCreateEntryDto(
        {
          direction: f.direction,
          amountCents: f.amountCents,
          categoryCode: f.categoryCode || 'other',
          occurredAtMs: localDayMs(f.dateOffset, TZ),
          note: f.noteText,
        },
        f.noteText,
        Date.now(),
      );
      await submitSingle(dto);
      this.setData({ recognizing: false });
      wx.showToast({ title: '记上了', icon: 'success' });
      // Q6：真页面 ⇒ 返回上一层（账本首页），不 setData 切 mode
      wx.navigateBack({ delta: 1 });
    } catch (err) {
      this.setData({ recognizing: false, tip: this.failTip(err) });
    }
  },

  /**
   * 失败文案口径 —— 与账本首页 `index.ts: failTip()` **逐字相同**。
   * 改一处必须改另一处（本批不抽公共文件，理由同 `localDayMs` 的注释）。
   */
  failTip(err: unknown): string {
    const e = asFailure(err);
    const code = e.code;
    if (code === ERR_NOT_LOGGED_IN) return '还没登录，这句没记上；请先点「微信一键登录」再记。';
    if (code === 4010) return '登录已过期，这句没记上；重新登录后请重说或手输。';
    if (code === -1) return '网络断了，这句没记上；连上网络后重说一次，或直接手动记。';
    if (Array.isArray(e.failedIndexes)) {
      const n = e.failedIndexes.map((x: number) => x + 1).join('、');
      return `第 ${n} 笔字段不合法，本批未记；请重说或手输。`;
    }
    return '这句没记上（本批未记）；请重说或手输。';
  },
});
