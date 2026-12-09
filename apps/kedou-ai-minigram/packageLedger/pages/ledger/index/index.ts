/**
 * 记账卡面页（L-3 · 300 §3.4 / 303 §4.2 C4 半屏抽屉）
 *
 * 流程：语音/手输一句 → normalize 出卡 → 底部升起半屏抽屉确认（金额/方向/分类/时间/备注可改）
 *      → 单笔写 entries 或「全部记上（N）」批量写 entries/batch → 成功跳列表。
 * 语音（A1a）：接 services/asr.ts 的按住说话链路 —— 按下即入 preparing（同步，不等授权）、
 *      上滑超阈值 = 取消、松手 → 识别文本 → 与手输**同一入口** recognizeText()。
 *      S2（录音中）与 S3（识别中）都是**同页浮层**，账本留在下面可见，不新增页面栈。
 * 分类 chips：进页 loadCategories() 读字典、按 attrs.direction 过滤，失败回退常量快照。
 * 抽屉遮罩：点遮罩先判未保存改动 → 二次确认（T1），不新增页面栈。
 * 失败（网络/401/整批 rollback）：停留抽屉 + 「重说/手输」提示，不半成功展示（T2 / 303 §6.1）。
 *
 * ⚠️ services/asr.ts 是**模块级单例**（recorder/pendingResolve 共享，onStop 只绑一次），
 *   chat 页也在用。所以本页必须：onHide/onUnload 取消录音并复位浮层；onShow 清上一页残留。
 */
import {
  Direction, CategoryChip, DraftEntry, NormalizeResult,
  normalizeText, loadCategories, submitSingle, submitBatch,
  buildCreateEntryDto, buildBatchDto, centsToYuan, formatPeriodDay,
  isAgentEnabled,
} from '../../../../services/ledger';
import {
  startAsr, releaseAsr, cancelAsr, onAsrState, getAsrState, getLastAsrFailure, onAsrAutoResult,
  type AsrPhase, type AsrFailure,
} from '../../../../services/asr';
// R1a：agent 段耗时的只读旁路（不改 NormalizeResult 形状）
import { getLastAgentTiming } from '../../../../services/ledger-agent';
import { getToken, isLoggedOut } from '../../../../utils/request';

const TZ = 480;
/** 上滑取消阈值（px）：与 chat 页语音口径一致，真机可调 */
const CANCEL_DY = 60;

/** 抽屉卡展示行：DraftEntry（service 消费的原始字段）+ WXML 直接能渲染的两个格式化字段 */
interface DecoratedEntry extends DraftEntry {
  amountYuan: string;
  dayText: string;
}

/** 语音状态回写 data 的 patch：字段与 data 同名同型、全可选（只写本次要改的） */
type AsrPatch = {
  asrPhase?: AsrPhase;
  asrSeconds?: number;
  asrClock?: string;
  asrCancelling?: boolean;
  panel?: 'none' | 's2' | 's3';
  tip?: string;
};

/** 失败对象的最小形状（LedgerApiError / 普通 Error / 网络 fail 都可能，字段一律可选） */
interface FailureLike {
  code?: number;
  failedIndexes?: unknown;
}

/** caught 值 → 可读形状（非对象一律当空对象，与原来 `err?.x` 的取值结果一致） */
function asFailure(e: unknown): FailureLike {
  return (e && typeof e === 'object' ? e : {}) as FailureLike;
}

/** 给每笔补展示字段（WXML 不能带参调方法），原始字段仍供 service 消费 */
function decorate(entries: DraftEntry[]): DecoratedEntry[] {
  return entries.map((e) => ({
    ...e,
    amountYuan: centsToYuan(e.amountCents || 0),
    dayText: e.occurredAtMs ? formatPeriodDay(e.occurredAtMs, TZ) : '时间未定',
  }));
}

/** 秒 → mm:ss（S2 环内「录音中 00:0X」） */
function clock(sec: number): string {
  const s = Math.max(0, Number(sec) || 0);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

Page({
  data: {
    radiusClass: '',
    /** 输入态：text 手输原文（语音结果也回填到这里，给用户改的机会） */
    text: '',
    // 语音浮层
    asrPhase: 'idle' as AsrPhase,
    asrSeconds: 0,
    /** 录音计时 mm:ss（WXML 不便算，这里算好） */
    asrClock: '00:00',
    /** 上滑已进入取消态（松手即丢弃） */
    asrCancelling: false,
    /** 浮层：none 无 / s2 录音中 / s3 识别中 */
    panel: 'none' as 'none' | 's2' | 's3',
    /** 上次 ASR 失败原因（只读旁路，供 C2 分流；A1a 不据此出整屏） */
    asrFailure: null as AsrFailure | null,
    /**
     * 语音可用态：`on` 正常 / `guest` 未登录置灰 / `off` 语音不可用（**A1a 不产出**）。
     * `off` 由 C1 在 refreshVoiceAvailability() 里接 `GET /api/ai/asr/health` 后置位。
     */
    voiceState: 'on' as 'on' | 'guest' | 'off',
    /** 出卡结果（抽屉确认用） */
    draft: null as NormalizeResult | null,
    /** 抽屉卡行（含 WXML 用的 amountYuan / dayText，由 decorate() 产出） */
    entries: [] as DecoratedEntry[],
    /** 抽屉开合 */
    drawerOpen: false,
    /** 未保存改动标记（遮罩二次确认） */
    dirty: false,
    /** 分类 chips（按方向过滤） */
    chips: [] as CategoryChip[],
    /** 当前方向（chips 随方向切换） */
    direction: 'expense' as Direction,
    /** 提示文案（错误/降级，含「重说/手输」恢复路径） */
    tip: '',
    /** 识别中（按钮态；语音路径上由 S3 浮层承接） */
    recognizing: false,
    /** 分段耗时（本地计时，不上报；真机排查 V2 的 3 秒预算用） */
    timing: '',
  },

  // ── 非渲染实例字段（不进 data，避免无谓 setData） ──
  _offAsrState: null as null | (() => void),
  /** 按下点 clientY（上滑取消判定基准） */
  _voiceStartY: 0,
  /** 按下时刻 / 拿到文本时刻（分段耗时） */
  _tVoice: 0,
  _tText: 0,
  /** S3 的 ‹：中止本次识别（丢弃在途结果） */
  _abort: false,
  /** 本页正在 await releaseAsr（松手路径）。60s 自动停走 _offAutoResult 订阅，不经过它 */
  _awaiting: false,
  /** 本页正在 await normalize */
  _normalizing: false,
  /** 60s 自动停的结果订阅退订函数（onHide 即退订，onShow 重新挂） */
  _offAutoResult: null as null | (() => void),
  /** 识别调用令牌：并发/中止时只认最后一次 */
  _runToken: 0,

  onLoad() {
    this.loadChips('expense');
    // 订阅语音状态：preparing/recording → S2；recognizing → S3。
    // ⚠️ idle 时**不回写 panel** —— 松手后先 idle 再进 normalize，S3 要接着亮着。
    this._offAsrState = onAsrState((s) => {
      const patch: AsrPatch = { asrPhase: s.phase, asrSeconds: s.seconds, asrClock: clock(s.seconds) };
      if (s.phase === 'idle') patch.asrCancelling = false;
      if (s.phase === 'preparing' || s.phase === 'recording') patch.panel = 's2';
      if (s.phase === 'recognizing') patch.panel = 's3';
      // idle 且本页既没在等识别、也没在 normalize → 浮层必须收起。
      // 这条兜的是「60s 自动停但识别没出文本（失败/取消）」：正常出文本时
      // 结果订阅已把 _awaiting 置 true，不会走到这里收浮层。
      if (s.phase === 'idle' && this.data.panel === 's3' && !this._awaiting && !this._normalizing) {
        patch.panel = 'none';
        if (s.autoStopped) {
          patch.tip = '最长 60 秒到了，这句没记上；请分段说一句再记。';
        }
      }
      this.setData(patch);
    });
    // 60s 自动停的结果：asr 内部发起的识别，没有页面 await，靠这条订阅接住文本
    this.subscribeAutoResult();
    const cur = getAsrState();
    this.setData({ asrPhase: cur.phase, asrSeconds: cur.seconds, asrClock: clock(cur.seconds) });
  },

  /**
   * 挂「60s 自动停结果」订阅。
   *
   * 幂等：onLoad 与 onShow 都会调用（onHide 已退订）。
   * ⚠️ onHide 必须退订 —— asr 是模块级单例，chat 页录音时本页若还在订阅，
   * 会把 chat 那 60 秒的文本串进账本页抽屉。
   */
  subscribeAutoResult() {
    if (this._offAutoResult) return;
    this._offAutoResult = onAsrAutoResult((text) => {
      // 用户已按 S3 的 ‹ 中止：这轮结果直接丢（不清 _abort，交给下次 onVoiceStart）
      if (this._abort) return;
      this._awaiting = true; // 先占位：让随后的 idle 不要把 S3 收掉
      this._tText = Date.now();
      this.setData({ text, panel: 's3', asrFailure: null, asrCancelling: false });
      void this.recognizeText(text).finally(() => {
        this._awaiting = false;
      });
    });
  },

  unsubscribeAutoResult() {
    if (this._offAutoResult) {
      this._offAutoResult();
      this._offAutoResult = null;
    }
  },

  onShow() {
    const app = getApp<IAppOption>();
    const cls = app.radiusClassOf ? app.radiusClassOf() : '';
    if (cls !== this.data.radiusClass) this.setData({ radiusClass: cls });

    this.refreshVoiceAvailability();

    // 回到前台重新挂「自动停结果」订阅（onHide 时已退订）
    this.subscribeAutoResult();

    // 两页共用单例的第一道闸：上一页/上次残留的录音不许带到本页
    if (getAsrState().phase !== 'idle') {
      cancelAsr();
      this.setData({ panel: 'none', asrCancelling: false });
    }
  },

  onHide() {
    this.teardownAsr();
    // 隐藏即退订：否则 chat 页那 60 秒的自动停文本会串到本页抽屉
    this.unsubscribeAutoResult();
  },

  onUnload() {
    this.teardownAsr();
    this.unsubscribeAutoResult();
    if (this._offAsrState) {
      this._offAsrState();
      this._offAsrState = null;
    }
  },

  /**
   * 离开页面/隐藏：取消录音 + 作废在途识别 + 收浮层（不卸载时退订由 onUnload 做）
   *
   * ⚠️ 第五条不变量（R1a 新增，06 §4.5-③ / 台账 9752）：这里**必须**递增 `_runToken`。
   *   `_abort` 只挡「松手路径」与「自动停结果订阅」，而 `recognizeText` 的校验点只判 token ⇒
   *   不递增的话，onHide 时在途的 agent/normalize 回来仍会 `setData({drawerOpen:true})` 到隐藏页，
   *   用户切回来看到抽屉莫名升起。R1a 把等待从 ~1 个短请求拉长到最长 2.5s~300s，窗口显著变大。
   */
  teardownAsr() {
    if (getAsrState().phase !== 'idle') cancelAsr();
    this._abort = true;
    this._runToken += 1; // 作废在途 recognizeText（只加这一行语义，不动 cancelAsr/_abort）
    this.setData({ panel: 'none', asrCancelling: false, recognizing: false });
  },

  /**
   * 语音可用态（FAB 三态）。
   *
   * A1a 只产出 `on` / `guest`；`off`（服务不可用）**故意留空**，由 C1 在此接
   * `GET /api/ai/asr/health`：`configured=false` → 置 `off` + FAB 提前置灰（走 S9 整屏）。
   * 接线点就在本函数，C1 不需要再找地方挂。
   */
  refreshVoiceAvailability() {
    const logged = !!getToken() && !isLoggedOut();
    const next: 'on' | 'guest' = logged ? 'on' : 'guest';
    if (next !== this.data.voiceState) this.setData({ voiceState: next });
  },

  /** 浮层用：阻止触摸穿透（滚动/误触下方元素） */
  noop() {},

  /** 载分类 chips（字典读源，失败回退快照） */
  async loadChips(direction: Direction) {
    const chips = await loadCategories(direction);
    this.setData({ chips, direction });
  },

  onInput(e: WechatMiniprogram.Input) {
    this.setData({ text: e.detail.value || '' });
  },

  /** 手输芯片快捷填充 */
  useSample(e: WechatMiniprogram.BaseEvent) {
    this.setData({ text: String(e.currentTarget.dataset.v || '') });
  },

  // ── 语音：按住说话（S2 → S3） ──

  /** 按住：进入录音（startAsr 内部同步入 preparing，首次授权 1s 级由面板兜住） */
  async onVoiceStart(e: WechatMiniprogram.TouchEvent) {
    if (this.data.drawerOpen || this.data.panel !== 'none') return;
    if (this.data.voiceState === 'guest') {
      wx.showToast({ title: '登录后就能按住说', icon: 'none' });
      return;
    }
    if (this.data.voiceState === 'off') {
      wx.showToast({ title: '语音暂时用不了，先手动记', icon: 'none' });
      return;
    }
    const t = e?.touches?.[0];
    this._voiceStartY = Number(t?.clientY || 0);
    this._tVoice = Date.now();
    this._tText = 0;
    this._abort = false;
    this.setData({ asrCancelling: false, asrFailure: null, tip: '' });
    await startAsr();
  },

  /** 按住期间移动：上滑超过阈值 → 取消态（面板文案随之变化） */
  onVoiceMove(e: WechatMiniprogram.TouchEvent) {
    if (this.data.asrPhase !== 'recording') return;
    const t = e?.touches?.[0];
    const dy = this._voiceStartY - Number(t?.clientY || 0);
    const cancelling = dy > CANCEL_DY;
    if (cancelling !== this.data.asrCancelling) this.setData({ asrCancelling: cancelling });
  },

  /**
   * 松手：取消态丢弃，否则结束录音并识别 → 文本回填 + 走与手输同一入口。
   *
   * ⚠️ 不能因 `asrPhase !== 'recording'` 就 return —— 首次按下要先走异步授权（preparing），
   * 那 1s 里手指已松；判定必须下沉到 releaseAsr()，否则会留一个没人收尾的录音（2026-10-11 事故）。
   */
  async onVoiceEnd() {
    if (this.data.asrCancelling) {
      cancelAsr();
      this.setData({ panel: 'none', asrCancelling: false });
      wx.showToast({ title: '已取消，这句没记', icon: 'none' });
      return;
    }
    if (getAsrState().phase === 'idle') {
      this.setData({ panel: 'none' });
      return;
    }
    // 60s 到点已自动停、正在识别：这一轮的文本由 subscribeAutoResult 接。
    // 这里若再走 releaseAsr 只会拿到 null，把 S3 提前收掉再被结果弹回来（可见闪动）。
    const st = getAsrState();
    if (st.phase === 'recognizing' && st.autoStopped) return;

    this._awaiting = true;
    const text = await releaseAsr();
    this._awaiting = false;
    this._tText = Date.now();
    const failure = getLastAsrFailure();
    this.setData({ asrFailure: failure });

    // S3 的 ‹ 已中止：结果直接丢
    if (this._abort) {
      this._abort = false;
      this.setData({ panel: 'none' });
      return;
    }
    if (!text) {
      this.setData({ panel: 'none' });
      // 太短是误触：asr.ts 已 toast「按住麦克风说话，松手识别」，这里不再叠一句
      if (failure === 'tooshort') return;
      this.setData({
        tip: failure === 'unconfigured'
          ? '语音暂时用不了，先手动记一笔；也可再试一次。'
          : '这句没记上，请重说一次或手输。',
      });
      return;
    }

    // 文本回填输入框（可改），再走统一识别入口
    this.setData({ text, panel: 's3' });
    void this.recognizeText(text);
  },

  /** 触摸被系统打断（来电/切后台）：按取消处理（preparing 态也要取消，否则授权回来会自己开麦） */
  onVoiceCancel() {
    if (getAsrState().phase !== 'idle') cancelAsr();
    this.setData({ panel: 'none', asrCancelling: false });
  },

  /** S3 的 ‹：中止本次识别（原型 abortRec → 回 S1 + toast「已取消，这句没记」） */
  abortRecognize() {
    this._abort = true;
    this._runToken += 1; // 丢弃在途 normalize 的回写
    this.setData({ panel: 'none', recognizing: false, asrCancelling: false });
    wx.showToast({ title: '已取消，这句没记', icon: 'none' });
  },

  // ── 识别与出卡 ──

  /** 手输按钮：文本 → 统一识别入口 */
  async recognize() {
    const raw = (this.data.text || '').trim();
    if (!raw) {
      this.setData({ tip: '先输入一句话，例如「今天午饭 35 元」；或按住说。' });
      return;
    }
    void this.recognizeText(raw);
  },

  /**
   * 统一识别入口：手输与语音都走这里（两条路行为必须一致）。
   * S3 浮层由调用方点亮（语音路径）；手输路径只靠按钮态「识别中…」。
   */
  async recognizeText(rawIn: string) {
    const raw = String(rawIn || '').trim();
    if (!raw) {
      this.setData({ panel: 'none', tip: '没收到内容，请重说一次或手输。' });
      return;
    }
    const token = ++this._runToken;
    this._normalizing = true;
    this.setData({ recognizing: true, tip: '' });
    try {
      const result = await normalizeText({ rawText: raw, clientTs: Date.now(), tzOffsetMin: TZ });
      if (token !== this._runToken) return; // 已中止或被新一次覆盖
      const all = result.draft.entries || [];
      const entries = all.filter((e) => e.direction && e.amountCents != null);
      // 被 filter 掉的笔数（R2：解析不出金额 → amount_cents=null，不出 ¥0.00 卡，但要告知「没记」）
      const noAmount = all.length - entries.length;
      if (!entries.length) {
        this.setData({ recognizing: false, panel: 'none', tip: '没识别出可记的账，请重说一次或手输。' });
        return;
      }
      const first = entries[0];
      const direction = (first.direction || 'expense') as Direction;
      await this.loadChips(direction);
      if (token !== this._runToken) return;
      this.setData({
        recognizing: false,
        panel: 'none',
        draft: result,
        entries: decorate(entries),
        direction,
        drawerOpen: true,
        dirty: false,
        tip: noAmount > 0 ? `另有 ${noAmount} 笔没说金额，没记` : '',
      });
      this.logTiming();
    } catch (err) {
      if (token !== this._runToken) return;
      const code = asFailure(err).code;
      const msg = code === 4010
        ? '登录已过期，请重新登录；这句没记上，可重说或手输。'
        : '这句没记上，请重说一次或手输。';
      this.setData({ recognizing: false, panel: 'none', tip: msg });
    } finally {
      this._normalizing = false;
    }
  },

  /**
   * 分段耗时（P4）：V2 的 3 秒 = 语音识别 + agent + normalize 之和，
   * 只有 timeout 时定位不到是哪一段慢。纯本地 `Date.now()` 差值，**不上报、不加接口**。
   *
   * R1a 增 agent 段（06 §4.1 第 5 项）：读 `ledger-agent.ts` 的模块级只读旁路
   * `getLastAgentTiming()`（照 `asr.ts` 的 `getLastAsrFailure()` 同款做法），
   * **不改 `NormalizeResult` 形状** —— 避免破 B 批调用方。
   * `fallback=none` = agent 主路径成功；`timeout` / `error` = 本次走了 R2 降级位；
   * `skip` = 本次因在途互斥被直接挡回（没发请求，**不是**超时 —— 别拿它当 06 §5.5 的超时证据）。
   *
   * 形态 1（`16` §8，`AGENT_ENABLED=false`）：agent 根本没被调过，`elapsedMs` 恒 0、
   * `degraded` 恒 `none` ⇒ **不许**打 `agent 0ms · fallback=none`（会被读成「agent 成功且 0ms」），
   * 转而打 `agent disabled` 且**不带** `fallback=` 段（避免与「用了降级位」混淆）。
   * 开关值从 `services/ledger` 读（`isAgentEnabled()`），页面不硬编码第二份。
   */
  logTiming() {
    if (!this._tVoice || !this._tText) return;
    const now = Date.now();
    const asrMs = this._tText - this._tVoice;
    const normMs = now - this._tText;
    const head = `voice→text ${asrMs}ms · normalize ${normMs}ms`;
    const tail = `total ${now - this._tVoice}ms`;
    let line: string;
    if (isAgentEnabled()) {
      const agent = getLastAgentTiming();
      line = `${head} · agent ${agent.elapsedMs}ms · fallback=${agent.degraded} · ${tail}`;
    } else {
      line = `${head} · agent disabled · ${tail}`;
    }
    // eslint-disable-next-line no-console
    console.log(`[ledger][timing] ${line}`);
    this.setData({ timing: line });
  },

  // ── 抽屉内编辑 ──

  /** 切方向 → 重新过滤 chips */
  switchDirection(e: WechatMiniprogram.BaseEvent) {
    const d = String(e.currentTarget.dataset.d) as Direction;
    this.loadChips(d);
    const entries = this.data.entries.map((x) => ({ ...x, direction: d }));
    this.setData({ entries: decorate(entries), dirty: true });
  },

  /** 抽屉内改字段（amount 元 → 分，方向/分类/时间/备注） */
  editAmount(e: WechatMiniprogram.Input) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const yuan = String(e.detail.value || '').trim();
    const cents = /^\d+(\.\d{1,2})?$/.test(yuan) ? Math.round(Number(yuan) * 100) : null;
    const entries = this.data.entries.slice();
    if (cents != null) entries[i] = { ...entries[i], amountCents: cents };
    this.setData({ entries: decorate(entries), dirty: true });
  },

  editDirection(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const d = String(e.currentTarget.dataset.d) as Direction;
    const entries = this.data.entries.slice();
    entries[i] = { ...entries[i], direction: d };
    this.setData({ entries: decorate(entries), dirty: true });
  },

  pickCategory(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const code = String(e.currentTarget.dataset.code || '');
    const entries = this.data.entries.slice();
    entries[i] = { ...entries[i], categoryCode: code };
    this.setData({ entries: decorate(entries), dirty: true });
  },

  /** 移除一笔（多笔确认 S5） */
  removeEntry(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const entries = this.data.entries.filter((_, idx) => idx !== i);
    this.setData({ entries: decorate(entries), dirty: true, tip: entries.length ? this.data.tip : '都删掉了，要重说或手输吗？' });
  },

  /** 点遮罩：未保存改动 → 二次确认；否则直接关 */
  onMaskTap() {
    if (this.data.dirty) {
      wx.showModal({
        title: '还没记上',
        content: '这笔还没确认，确定放弃吗？可重说或手输。',
        confirmText: '放弃',
        cancelText: '继续改',
        success: (r) => { if (r.confirm) this.setData({ drawerOpen: false, dirty: false }); },
      });
      return;
    }
    this.setData({ drawerOpen: false });
  },

  /** 去账目列表 */
  goList() {
    wx.navigateTo({ url: '/packageLedger/pages/ledger/list/list' });
  },

  /** 重说 / 手输：关抽屉回输入态 */
  onResay() {
    this.setData({ drawerOpen: false, tip: '按住说一次，或直接手输。' });
  },

  onManual() {
    this.setData({ drawerOpen: false, text: '', tip: '请直接手输一句话记账。' });
  },

  /** 单笔确认落库 */
  async confirmSingle() {
    const entry = this.data.entries[0];
    if (!entry) return;
    try {
      const dto = buildCreateEntryDto(entry, this.data.text, Date.now());
      await submitSingle(dto);
      wx.showToast({ title: '记上了', icon: 'success' });
      this.setData({ drawerOpen: false, dirty: false, text: '', draft: null, entries: [] });
      wx.navigateTo({ url: '/packageLedger/pages/ledger/list/list' });
    } catch (err) {
      this.setData({ tip: this.failTip(err) });
    }
  },

  /** 批量确认落库（S5：全部记上 N，1..5 笔；整批失败停留抽屉提示） */
  async confirmBatch() {
    try {
      const dto = buildBatchDto(this.data.entries, Date.now()); // 超 5 笔前端前置拦截
      await submitBatch(dto);
      wx.showToast({ title: '全部记上了', icon: 'success' });
      this.setData({ drawerOpen: false, dirty: false, text: '', draft: null, entries: [] });
      wx.navigateTo({ url: '/packageLedger/pages/ledger/list/list' });
    } catch (err) {
      // 整批 rollback / 前置拦截 → 停留抽屉，无半成功展示
      this.setData({ tip: this.failTip(err) });
    }
  },

  failTip(err: unknown): string {
    const e = asFailure(err);
    const code = e.code;
    if (code === 4010) return '登录已过期，这句没记上；重新登录后请重说或手输。';
    if (Array.isArray(e.failedIndexes)) {
      const n = e.failedIndexes.map((x: number) => x + 1).join('、');
      return `第 ${n} 笔字段不合法，本批未记；请重说或手输。`;
    }
    return '这句没记上（本批未记）；请重说或手输。';
  },

  /** 展示辅助：金额 分→元 */
  yuan(cents: number): string {
    return centsToYuan(cents || 0);
  },

  /** 展示辅助：时间 毫秒→日期 */
  day(ms: number): string {
    return ms ? formatPeriodDay(ms, TZ) : '时间未定';
  },
});
