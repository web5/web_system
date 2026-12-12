/**
 * 记账卡面页（L-3 · 300 §3.4 / 303 §4.2 C4 半屏抽屉）
 *
 * 流程：语音/手输一句 → normalize 出卡 → 底部升起半屏抽屉确认（金额/方向/分类/时间/备注可改）
 *      → 单笔写 entries 或「全部记上（N）」批量写 entries/batch → 成功跳列表。
 * 语音（A1a）：接 services/asr.ts 的按住说话链路 —— 按下即入 preparing（同步，不等授权）、
 *      B1 起按住期间**左右横移**判定（左移超阈值 = 取消 / 右移超阈值 = 接受 / 中性松手 = 接受），
 *      松手 → 识别文本 → 与手输**同一入口** recognizeText()。
 *      几何阈值不写在本文件，统一走 `services/voice-gesture.ts`（与 chat 页同一份）。
 *      S2（录音中）与 S3（识别中）都是**同页浮层**，账本留在下面可见，不新增页面栈。
 * 分类 chips：进页 loadCategories() 读字典、按 attrs.direction 过滤，失败回退常量快照。
 * 抽屉遮罩：点遮罩先判未保存改动 → 二次确认（T1），不新增页面栈。
 * 失败（网络/401/整批 rollback）：停留抽屉 + 「重说/手输」提示，不半成功展示（T2 / 303 §6.1）。
 *
 * ⚠️ services/asr.ts 是**模块级单例**（recorder/pendingResolve 共享，onStop 只绑一次），
 *   chat 页也在用。所以本页必须：onHide/onUnload 取消录音并复位浮层；onShow 清上一页残留。
 */
import {
  Direction, CategoryChip, DraftEntry, NormalizeResult, ListItem,
  normalizeText, loadCategories, submitSingle, submitBatch,
  buildCreateEntryDto, buildBatchDto, centsToYuan, formatPeriodDay,
  isAgentEnabled, CATEGORY_FALLBACK, getLastRuleDropCount, CATEGORY_LABELS,
  listEntries, fetchSummary,
} from '../../../../services/ledger';
import {
  startAsr, releaseAsr, cancelAsr, onAsrState, getAsrState, getLastAsrFailure, onAsrAutoResult,
  type AsrPhase, type AsrFailure,
} from '../../../../services/asr';
// R1a：agent 段耗时的只读旁路（不改 NormalizeResult 形状）
import { getLastAgentTiming } from '../../../../services/ledger-agent';
// B1（2026-12-11）：按住说话的**手势阈值与判定**——ledger / chat 两侧引用同一份，
// 不许各写一份常量（派单原文），也不许塞进 services/asr.ts（那个模块是单例，且
// `tests/ledger-*.test.ts` 用部分形状 mock 只给了 6 个函数，加符号会炸整组用例）。
import { type VoiceSwipeState, decideVoiceSwipe, swipeDx, swipeCancels } from '../../../../services/voice-gesture';
import { getToken, isLoggedOut, ERR_NOT_LOGGED_IN } from '../../../../utils/request';

/**
 * 登录态判据（D2）：与 `services/auth.ts` 的 `isLoggedIn()` **同式**
 * （`!!getToken() && !isLoggedOut()`），本页已有同式用法见 `refreshVoiceAvailability()`。
 *
 * ⚠️ 为什么不直接 `import { isLoggedIn } from services/auth`（2026-12-11 实测）：
 *   `tests/ledger-agent.test.ts` / `tests/ledger-agent-blind.test.ts` 用 `jest.mock('utils/request')`
 *   给了**部分形状**（get/post/request/getToken/isLoggedOut），一旦本页 import `services/auth`，
 *   auth.ts 模块级会执行 `setLoginEnsurer(ensureLogin)` → `request_1.setLoginEnsurer is not a function`
 *   ⇒ 两个套件 27 条用例全挂（与业务无关，纯 mock 形状缺口）。
 *   本页不引入 auth 即可避开，且判据表达式与 auth 完全一致，不存在第二套语义。
 */
function loggedInNow(): boolean {
  return !!getToken() && !isLoggedOut();
}

const TZ = 480;
/** 首页条目流上限（本月最近 N 笔；完整账目走底部「查看全部账目 ›」进 list 页分页） */
const STREAM_LIMIT = 50;
// B1（2026-12-11）：原来的 `CANCEL_DY = 60`（上滑取消阈值）**已删**。
// 理由：手势改成横向主导后纵向不参与判定，留着只会成为第二套语义的尸体常量；
// 阈值统一由 `services/voice-gesture.ts` 的 `VOICE_SWIPE` 提供（CANCEL_DX:-56 / ACCEPT_DX:32）。

/** 抽屉卡展示行：DraftEntry（service 消费的原始字段）+ WXML 直接能渲染的格式化字段 */
interface DecoratedEntry extends DraftEntry {
  amountYuan: string;
  dayText: string;
  /** R27：输入框原文。**不**回填 `0.00` —— 用户清空时若被写回 0.00，等于跟用户抢输入 */
  amountInput: string;
  /** R15：日期态（day 已定 / month 只到月 / fallback 没识别出来） */
  dateState: DateState;
  /** R15：日期行文案（未定时不许编日期） */
  dateText: string;
  /** R15：日期行下方的解释（month / fallback 两档各一句；day 档为空） */
  dateHint: string;
  /** R22：分类中文名（原型 S4 `:662` 的 `.tag`；WXML 不能查表，这里算好） */
  categoryLabel: string;
  /** R22：分类没听出来（缺省 / `other`）→ 显示「没听出类别，点一下选」 */
  categoryUnknown: boolean;
  /** R27：金额非法（空 / 0 / 非数字）→ 输入框描红 */
  amountErr?: boolean;
  /** R18：备注输入框原文 */
  noteText: string;
}

/** R15/R16：日期三态 —— 决定「日期行怎么显示」与「主按钮能不能点」 */
type DateState = 'day' | 'month' | 'fallback';

/** 备注上限（与后端 `LEDGER_FIELD_MAX.note` 同值 30；原型 S6 `:880` `data-maxlen="30"`） */
const NOTE_MAX = 30;
/** R15 日期候选（与 R28 手输时间快选同一套语义：今天/昨天/前天） */
const DATE_PRESETS: Array<{ label: string; offsetDays: number }> = [
  { label: '今天', offsetDays: 0 },
  { label: '昨天', offsetDays: 1 },
  { label: '前天', offsetDays: 2 },
];

/**
 * R15：日期态判定。
 *
 * 依据只有两个**后端已返回**的字段（`DraftEntry` 已声明）：`occurredAtMs` / `dateRaw`。
 * - `occurredAtMs != null` ⇒ 已定到日 ⇒ `day`
 * - 未定 + `dateRaw` 形如「N月…」⇒ 只到月 ⇒ `month`（原型 S4b「11月 · 哪天？」）
 * - 未定 + 其余 ⇒ 没识别出来 ⇒ `fallback`（原型 S4c「未识别，点这里选」）
 *
 * ⚠️ 不用 `dateFromFallback` 单独判：month 档后端给的是 `dateFromFallback=false` +
 *    `occurredAtMs=null`，与 fallback 档的差别**只在 dateRaw 有没有「N月」**，所以按 dateRaw 判更直接。
 */
function dateStateOf(e: DraftEntry): DateState {
  if (e.occurredAtMs != null) return 'day';
  return /^\s*\d{1,2}\s*月/.test(String(e.dateRaw || '')) ? 'month' : 'fallback';
}

/** R15：日期行文案。`month` 档取用户说的那个月，**不编具体哪天**（M31：不许落成 1 号或今天） */
function dateTextOf(e: DraftEntry): string {
  const st = dateStateOf(e);
  if (st === 'day') return formatPeriodDay(e.occurredAtMs as number, TZ);
  if (st === 'month') {
    const m = /^\s*(\d{1,2})\s*月/.exec(String(e.dateRaw || ''));
    return m ? `${Number(m[1])}月 · 哪天？` : '未识别，点这里选';
  }
  return '未识别，点这里选';
}

/**
 * R15/R28：本地某天 0 点的 UTC 毫秒（tz 按分钟）。
 * `offsetDays=0` 今天、1 昨天、2 前天 —— 落库值是**点选那天的 0 点**，不是「现在」。
 */
function localDayMs(offsetDays: number, tz: number): number {
  const shifted = Date.now() + tz * 60000;
  const dayIdx = Math.floor(shifted / 86400000);
  return (dayIdx - offsetDays) * 86400000 - tz * 60000;
}

/**
 * R15：日期行下方的解释（原型 S4b `:726` / S4c `:774` 两段逐字口径）。
 * `day` 档不需要解释，返回空串（WXML 用 wx:if 收掉）。
 */
function dateHintOf(e: DraftEntry): string {
  const st = dateStateOf(e);
  if (st === 'month') {
    const raw = String(e.dateRaw || '').replace(/晚上|早上|中午|下午/g, '');
    return `你只说了「${raw}」，没说哪天 —— 先选一天，才记得上。`;
  }
  if (st === 'fallback') return '时间说法没听准，但金额和分类都抽到了 —— 这笔不丢。';
  return '';
}

/** 给每笔补展示字段（WXML 不能带参调方法），原始字段仍供 service 消费 */
function decorate(entries: DraftEntry[]): DecoratedEntry[] {
  return entries.map((e) => {
    // R22：`categoryCode` 可能缺省（后端没抽到）—— 展示侧统一兜到 `other`，
    // 与 `buildCreateEntryDto` 的落库口径（`draft.categoryCode || 'other'`）保持一致；
    // **只改展示，不改 `categoryCode` 本身**（提交契约不变）。
    const code = e.categoryCode || 'other';
    return {
      ...e,
      amountYuan: centsToYuan(e.amountCents || 0),
      dayText: e.occurredAtMs ? formatPeriodDay(e.occurredAtMs, TZ) : '时间未定',
      amountInput: e.amountCents == null ? '' : centsToYuan(e.amountCents),
      dateState: dateStateOf(e),
      dateText: dateTextOf(e),
      dateHint: dateHintOf(e),
      categoryLabel: CATEGORY_LABELS[code] || code,
      categoryUnknown: !e.categoryCode || code === 'other',
      noteText: e.note || '',
    };
  });
}

/** 只重算日期相关的展示字段（R15 选完日期后调用；不动金额输入框原文） */
function reDate(e: DecoratedEntry): DecoratedEntry {
  return {
    ...e,
    dateState: dateStateOf(e),
    dateText: dateTextOf(e),
    dateHint: dateHintOf(e),
    dayText: e.occurredAtMs ? formatPeriodDay(e.occurredAtMs, TZ) : '时间未定',
  };
}

/** 语音状态回写 data 的 patch：字段与 data 同名同型、全可选（只写本次要改的） */
type AsrPatch = {
  asrPhase?: AsrPhase;
  asrSeconds?: number;
  asrClock?: string;
  asrArc?: VoiceSwipeState;
  panel?: 'none' | 's2' | 's3';
  tip?: string;
};

/** 失败对象的最小形状（LedgerApiError / 普通 Error / 网络 fail 都可能，字段一律可选） */
interface FailureLike {
  /** 服务端错误码（数字，如 4010）或本地未登录码（字符串 ERR_NOT_LOGGED_IN）——D2 起放宽为二者之一 */
  code?: number | string;
  failedIndexes?: unknown;
}

/** caught 值 → 可读形状（非对象一律当空对象，与原来 `err?.x` 的取值结果一致） */
function asFailure(e: unknown): FailureLike {
  return (e && typeof e === 'object' ? e : {}) as FailureLike;
}

/** 秒 → mm:ss（S2 环内「录音中 00:0X」） */
function clock(sec: number): string {
  const s = Math.max(0, Number(sec) || 0);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// ═══════════════════════════════════════════════════════════════
// R01–R03：账本首页（本月汇总 + 按日分组条目流）
// ═══════════════════════════════════════════════════════════════

/** 首页条目行（ListItem + WXML 直接能渲染的展示字段） */
interface HomeItem {
  id: string;
  /** 类目首字（原型 S1 `.ic`：餐 / 交 / 购） */
  iconText: string;
  /** 主标题：有备注用备注，否则用类目名（原型 `<b>早饭</b>`） */
  title: string;
  /** 副标题：时段 · 录入方式（原型 `上午 · 语音`） */
  sub: string;
  /** 金额文本（支出带 `-`，收入带 `+`；原型 `-12.00`） */
  moneyText: string;
  income: boolean;
}

/** 一天的条目桶（原型 S1 `.day-h` + 当日小计） */
interface DayGroup {
  key: string;
  /** 天头：今天 11月27日 / 昨天 11月26日 / 11月25日 */
  dayText: string;
  /** 当日小计：支出 ¥53.50 / 收入 ¥12,000.00 / 支出 ¥53.50 · 收入 ¥20.00 */
  sumText: string;
  items: HomeItem[];
}

/**
 * 本月时间窗（本地时区）。
 * `fromMs` = 本月 1 日 0 点；`toMs` = 下月 1 日 0 点 − 1ms（保证 23:59 的账落在本月）。
 */
function monthRange(nowMs: number, tz: number): { fromMs: number; toMs: number; label: string } {
  const local = new Date(nowMs + tz * 60000);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const fromMs = Date.UTC(y, m, 1) - tz * 60000;
  const toMs = Date.UTC(y, m + 1, 1) - tz * 60000 - 1;
  return { fromMs, toMs, label: `${m + 1}月` };
}

/** 本地日期键 `YYYY-MM-DD`（分组用，与 `formatPeriodDay` 同口径） */
function dayKeyOf(ms: number, tz: number): string {
  return formatPeriodDay(ms, tz);
}

/** 天头文案：今天 11月27日 / 昨天 11月26日 / 11月25日（原型 S1 三种形态） */
function dayTitleOf(key: string, nowMs: number, tz: number): string {
  const todayKey = dayKeyOf(nowMs, tz);
  const yKey = dayKeyOf(nowMs - 86400000, tz);
  const parts = key.split('-');
  const md = parts.length === 3 ? `${Number(parts[1])}月${Number(parts[2])}日` : key;
  if (key === todayKey) return `今天 ${md}`;
  if (key === yKey) return `昨天 ${md}`;
  return md;
}

/** 时段文案（原型 `上午 · 语音` 的前半段）。按本地小时切 */
function periodOf(ms: number, tz: number): string {
  const h = new Date(ms + tz * 60000).getUTCHours();
  if (h < 6) return '凌晨';
  if (h < 12) return '上午';
  if (h < 18) return '下午';
  return '晚上';
}

/**
 * D4 的 `source` 中文映射（与 `list.ts` 同一取值域：`ENUM('voice','manual')`）。
 * 未知值兜底显示原值 —— 宁可显示英文，也不能吞成空白。
 */
const SOURCE_LABELS: Record<string, string> = { manual: '手动记账', voice: '语音记账' };

function sourceText(src: string): string {
  return SOURCE_LABELS[src] || src;
}

/** ListItem → 首页条目行 */
function toHomeItem(it: ListItem, tz: number): HomeItem {
  const label = CATEGORY_LABELS[it.categoryCode] || it.categoryCode || '其他';
  const income = it.direction === 'income';
  const yuan = centsToYuan(Math.abs(Number(it.amountCents) || 0));
  return {
    id: it.id,
    iconText: label.slice(0, 1),
    title: it.note || label,
    sub: `${periodOf(it.occurredAtMs, tz)} · ${sourceText(it.source)}`,
    moneyText: `${income ? '+' : '-'}${yuan}`,
    income,
  };
}

/** 按日分组 + 当日小计（原型 S1 `.day-h` 右侧 `支出 ¥53.50`） */
function groupByDay(items: ListItem[], nowMs: number, tz: number): DayGroup[] {
  const order: string[] = [];
  const map: Record<string, { expense: number; income: number; items: HomeItem[] }> = {};
  items.forEach((it) => {
    const key = dayKeyOf(it.occurredAtMs, tz);
    if (!map[key]) {
      map[key] = { expense: 0, income: 0, items: [] };
      order.push(key);
    }
    const cents = Math.abs(Number(it.amountCents) || 0);
    if (it.direction === 'income') map[key].income += cents;
    else map[key].expense += cents;
    map[key].items.push(toHomeItem(it, tz));
  });
  return order.map((key) => {
    const b = map[key];
    const segs: string[] = [];
    if (b.expense > 0) segs.push(`支出 ¥${centsToYuan(b.expense)}`);
    if (b.income > 0) segs.push(`收入 ¥${centsToYuan(b.income)}`);
    return { key, dayText: dayTitleOf(key, nowMs, tz), sumText: segs.join(' · '), items: b.items };
  });
}

Page({
  data: {
    radiusClass: '',
    /**
     * 登录态（D2）：false 时整页只渲染登录引导卡（login-gate 铺满覆盖），
     * 不让未登录用户先填一遍再在提交处失败。判据与发现页同源（services/auth isLoggedIn）。
     */
    loggedIn: true,

    // ── R01：记账落点 = 账本首页；手输/识别降为二级动作 ──
    /**
     * Q6（2026-12-11 流程级对齐）：手输**已独立成页** `pages/ledger/manual/manual`，
     * 本页因此不再有 `mode: 'home' | 'manual'` 这一层状态机 —— 页面永远就是账本首页。
     *
     * 🔴 与硬约束「不新增页面栈」的关系（这条必须写清楚，别让后人以为约束被破了）：
     *   · 那条约束的**本意是保录音浮层**：S2/S3 是同页覆盖在账本上的，录音/识别不能跨页，
     *     否则手指按住的东西会被一次 navigateTo 打断（asr 是模块级单例，跳页即 teardown）。
     *     ⇒ 录音态**仍然**是同页浮层，一个页面栈都没加。
     *   · 手输是**整页表单**，与录音流程零耦合，它本来就该有自己的一层栈 ——
     *     改前用同页 mode 的代价是「系统侧滑 / 安卓物理返回直接退出整个记账页回发现页」
     *     （页内 ‹ 能回首页，系统返回不行，因为它压根不是上一层页面）。
     *   ⇒ 结论：**录音不跨页**这条一点没松，松的只是「手输也得挤在同一页」这条副产品。
     */
    /** 本月标签（原型 hero 右上 `11月`） */
    monthLabel: '',
    /** R02：本月支出 / 收入 / 结余（元，两位小数） */
    monthExpenseYuan: '0.00',
    monthIncomeYuan: '0.00',
    monthBalanceYuan: '0.00',
    /** R03：按日分组条目流 */
    dayGroups: [] as DayGroup[],
    /** 本月总笔数（`全部 ›` 旁的可信计数；来自 summary 的 count） */
    monthCount: 0,
    /** 首页加载态 / 是否已加载过（空态只在「加载完且 0 笔」时出，避免闪一下空态） */
    homeLoading: false,
    homeLoaded: false,
    homeError: '',


    // ── R26：手输五字段表单（原型 S6 `:865-912`）──
    // Q6（2026-12-11）起这段状态与在 `packageLedger/pages/ledger/manual/manual.ts`
    // （独立页自己的 data）。本页不再持有 `form / formDatePick / formCanSubmit`，
    // 抽屉的 `entries` 与手输表单本来就**不该混状态**，现在由页面边界天然隔开。


    // ── R31：麦克风权限三因分流（原型 S10 auth `:962-1004`） ──
    /** 权限整页是否打开 */
    authOpen: false,
    /**
     * 三因：`denied` 用户拒过（再按也不弹窗）/ `system` 微信没有系统麦克风权限 / `ok` 刚在设置里打开了
     */
    authKind: 'denied' as 'denied' | 'system' | 'ok',

    // ── R32：隐私授权出口（原型 S10 privacy `:1007-1029`） ──
    /** 隐私未同意整页是否打开（平台弹窗被拒后由页面接住，给「不同意，先手动记」出口） */
    privacyOpen: false,
    // 语音浮层
    asrPhase: 'idle' as AsrPhase,
    asrSeconds: 0,
    /** 录音计时 mm:ss（WXML 不便算，这里算好） */
    asrClock: '00:00',
    /**
     * B1（2026-12-11）：按住期间的横向手势态（`mid` 中性 / `cancel` 左移过阈值 / `accept` 右移过阈值）。
     * 改前是布尔 `asrCancelling`（只认上滑）。**判定只有一处** —— `onVoiceMove` 调
     * `services/voice-gesture.ts` 的 `decideVoiceSwipe()`；本字段只存结果供 WXML 换弧带高亮与文案。
     */
    asrArc: 'mid' as VoiceSwipeState,
    /**
     * R12：录音被系统打断（来电 / 切后台 / 触摸被系统收走）。
     * true ⇒ S2 面板上盖一层「被打断了 / 这句没记上」+ 手动记/重说双出口。
     * 改前 `onVoiceCancel()` 是**静默收起**，用户不知道这句到底记没记。
     */
    asrInterrupted: false,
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

    // ── R14：确认卡原话回显（原型 S4 `:649`「你刚说：“午饭三十五”」） ──
    /** 打开抽屉时的**原话**（手输/语音同一入口，取 rawText 原文，不做任何加工） */
    rawText: '',

    // ── R17：超 5 笔丢弃告知（原型 S5 `:833-838`） ──
    /** 本次解析因超 5 笔被丢弃的**段数**（服务层只读旁路 `getLastRuleDropCount()`） */
    droppedCount: 0,

    // ── R15/R16/R28：日期可选 + 主按钮可提交边界 ──
    /** 当前展开日期候选的卡序号（-1 = 全部收起） */
    datePickIndex: -1,
    /** 日期候选（今天/昨天/前天；R28 手输时间快选同一套语义） */
    datePresets: DATE_PRESETS,
    /**
     * R16：主按钮是否可点。
     * 判据 = **每一笔**都已定到日（occurredAtMs != null）且金额 > 0。
     * 日期未定时置灰，但**同时**由 R15 提供「点日期行选一天 / 就记今天」的修复路径 ——
     * 两条必须同批上线，只做置灰会把「日期未定」变成彻底提交不了且无法自救。
     */
    canSubmit: false,

    // ── R24：多笔合计（原型 S5 `:836`） ──
    /** 多笔时的合计（元，两位小数）；单笔为空串（单笔金额已在主角位展示） */
    multiTotalYuan: '',

    // ── R29/R30：失败与降级整页态（原型 S7 `:915-956` 两态同屏） ──
    /** 失败整页是否打开 */
    failOpen: false,
    /** 失败类型：unclear 没听清 / offline 网络断了（R30：两者恢复路径完全不同，不许共用一句） */
    failKind: 'unclear' as 'unclear' | 'offline',
    /** 「上次识别到」的原话（R29；为空时不显示这一段） */
    failHeard: '',
    /** 有几句没解析出金额（R29 的「不会记成 0 元」说明只在有值时出现） */
    failNoAmount: 0,

    // ── R33：语音服务不可用整页态（原型 S9 `:1032-1042`） ──
    /** 语音不可用整页是否打开（`voiceState==='off'` 时由 FAB 触发） */
    unavailableOpen: false,
  },

  // ── 非渲染实例字段（不进 data，避免无谓 setData） ──
  _offAsrState: null as null | (() => void),
  /** B1：按下点 clientX（左右横移判定基准）。纵向不再参与判定，因此不再记 clientY。 */
  _voiceStartX: 0,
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
  /** 类目 → 方向映射缓存（首屏建一次；字典是静默请求，失败回退快照不抛） */
  _dirMap: null as null | Record<string, Direction>,
  /** 识别调用令牌：并发/中止时只认最后一次 */
  _runToken: 0,

  onLoad() {
    // D2：未登录时**零接口请求** —— 不靠「视觉上被登录墙盖住」当判据（那会让验收者把
    // 「未登录态仍有 /api/ 请求」记成「登录门没生效」）。字典直接用常量快照，
    // 登录后 onLogged 会补拉服务端字典。
    if (loggedInNow()) {
      this.loadChips('expense');
      // R01–R03：账本首页数据（本月汇总 + 条目流）。未登录不进这一支 ⇒ 零请求。
      void this.loadHome();
    } else {
      this.setData({ chips: CATEGORY_FALLBACK.filter((c) => c.direction === 'expense') });
    }
    // 订阅语音状态：preparing/recording → S2；recognizing → S3。
    // ⚠️ idle 时**不回写 panel** —— 松手后先 idle 再进 normalize，S3 要接着亮着。
    this._offAsrState = onAsrState((s) => {
      const patch: AsrPatch = { asrPhase: s.phase, asrSeconds: s.seconds, asrClock: clock(s.seconds) };
      if (s.phase === 'idle') patch.asrArc = 'mid';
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
      this.setData({ panel: 's3', asrFailure: null, asrArc: 'mid', asrInterrupted: false });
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

    // D2：登录门前置。每次回到前台重判（可能在别的页退出登录 / 刚登录完返回）
    const loggedIn = loggedInNow();
    if (loggedIn !== this.data.loggedIn) this.setData({ loggedIn });

    this.refreshVoiceAvailability();

    // 回到前台重新挂「自动停结果」订阅（onHide 时已退订）
    this.subscribeAutoResult();

    // 两页共用单例的第一道闸：上一页/上次残留的录音不许带到本页
    if (getAsrState().phase !== 'idle') {
      cancelAsr();
      this.setData({ panel: 'none', asrArc: 'mid' });
    }

    // R01–R03：回到首页即刷新账本（从 list/统计页返回、或手输页 navigateBack 回来都要看到最新数）
    // Q6 起本页只有账本首页这一态，不再需要「手输模式不刷」的分支。
    if (loggedIn) void this.loadHome();
  },

  /**
   * D2：登录墙回信（login-gate 的 `bind:logged`）——登录成功收起登录墙。
   * 顺带补拉分类字典：未登录时 onLoad 走的是**零请求**分支（只用 CATEGORY_FALLBACK 常量快照），
   * 登录后这里换成服务端字典（幂等，重复调用无副作用）。
   */
  onLogged() {
    this.setData({ loggedIn: true });
    void this.loadChips(this.data.direction);
    // R01–R03：登录成功补拉账本首页（onLoad 的未登录分支是零请求，数据要在这里补）
    void this.loadHome();
  },

  onHide() {
    // R12：「切到了后台」也是打断的一种。判据取**录音面板正开着**（panel==='s2'）——
    // 不用 `asrPhase`，因为提交成功后 navigateTo 也会触发 onHide，那时不该报「被打断了」。
    const recording = this.data.panel === 's2';
    this.teardownAsr();
    // 隐藏即退订：否则 chat 页那 60 秒的自动停文本会串到本页抽屉
    this.unsubscribeAutoResult();
    // teardownAsr 会把面板收掉；录音中被切走则把它立回来，回前台让用户看到「被打断了」
    if (recording) this.setData({ panel: 's2', asrInterrupted: true, asrArc: 'mid' });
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
    this.setData({ panel: 'none', asrArc: 'mid', recognizing: false });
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

  // ── R01–R03：账本首页数据 ──

  /**
   * 类目 → 收支方向映射（**服务端字典为源**，不用本地快照猜）。
   *
   * 为什么要它：`GET /api/ai/ledger/summary` **没有 direction 参数**（DTO 只收
   * fromMs/toMs/groupBy/tzOffsetMin），所以「本月支出 / 本月收入」只能按类目方向把桶拆开。
   * 本地 `CATEGORY_FALLBACK` 也能拆，但那是快照；字典才是真源，故用 `loadCategories` 两向各取一次。
   * 失败时 `loadCategories` 内部已回退快照（不抛），所以这里不会把首页打成错误态。
   */
  async ensureDirMap(): Promise<Record<string, Direction>> {
    if (this._dirMap) return this._dirMap;
    const [exp, inc] = await Promise.all([loadCategories('expense'), loadCategories('income')]);
    const map: Record<string, Direction> = {};
    exp.forEach((c) => { map[c.code] = 'expense'; });
    inc.forEach((c) => { map[c.code] = 'income'; });
    this._dirMap = map;
    return map;
  },

  /**
   * 拉账本首页数据：本月汇总（R02）+ 本月条目流（R03）。
   *
   * 🔴 硬约束②「未登录零接口请求」：函数第一行就判 `loggedInNow()` 直接 return。
   *    本函数一次会发 3 个请求（字典×2 首屏 + summary + entries），不判就是三个白请求。
   *
   * 汇总用 `fetchSummary`（服务端 SUM，精确），**不是**把条目流自己加起来 ——
   * 条目流有 `STREAM_LIMIT` 上限，拿它求和会在笔数多时算错。
   */
  async loadHome() {
    if (!loggedInNow()) return;
    const now = Date.now();
    const r = monthRange(now, TZ);
    this.setData({ homeLoading: true, homeError: '', monthLabel: r.label });
    try {
      const dirMap = await this.ensureDirMap();
      const [sum, page] = await Promise.all([
        fetchSummary({ fromMs: r.fromMs, toMs: r.toMs, groupBy: 'category', tzOffsetMin: TZ }),
        listEntries({ fromMs: r.fromMs, toMs: r.toMs, limit: STREAM_LIMIT }),
      ]);
      let expense = 0;
      let income = 0;
      sum.buckets.forEach((b) => {
        // 字典里没登记的类目按支出算（与 `buildCreateEntryDto` 的 `|| 'other'` 默认一致）
        if ((dirMap[b.key] || 'expense') === 'income') income += b.amountCents;
        else expense += b.amountCents;
      });
      this.setData({
        monthExpenseYuan: centsToYuan(expense),
        monthIncomeYuan: centsToYuan(income),
        monthBalanceYuan: centsToYuan(income - expense),
        monthCount: sum.count,
        dayGroups: groupByDay(page.items, now, TZ),
        homeLoading: false,
        homeLoaded: true,
        homeError: '',
      });
    } catch (err) {
      const code = asFailure(err).code;
      // 401/4010 由 request 全局兜底（登录墙），这里只区分网络与其它
      this.setData({
        homeLoading: false,
        homeLoaded: true,
        homeError: code === -1 ? '网络断了，账本没刷新；下拉或点这里重试' : '账本没加载出来，点这里重试',
      });
    }
  },

  /** 首页重试（错误条点击） */
  retryHome() {
    void this.loadHome();
  },

  /**
   * R06：导航「＋」/ 空态「手输试试」/ 抽屉「改成手动输入」/ 各处降级出口
   * → **进手输独立页**（Q6，2026-12-11）。
   *
   * 改前：`setData({ mode: 'manual' })`，页面栈始终 1 层 ⇒ 系统侧滑 / 安卓物理返回
   * 会**直接退出整个记账页回发现页**，而不是回账本首页（页内 ‹ 能回，系统返回不行）。
   * 现在：`navigateTo` 真页面，返回链自然变成 manual → ledger → 发现页。
   *
   * 🔴 全页**唯一**的手输入口就是这里：新增一处入口请继续调本方法，不要各自写 navigateTo。
   */
  goManual() {
    wx.navigateTo({ url: '/packageLedger/pages/ledger/manual/manual' });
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
      // R33：语音不可用 → 整页降级态（原型 S9），改前是一句 toast
      this.openUnavailable();
      return;
    }
    const t = e?.touches?.[0];
    this._voiceStartX = Number(t?.clientX || 0);
    this._tVoice = Date.now();
    this._tText = 0;
    this._abort = false;
    this.setData({ asrArc: 'mid', asrFailure: null, asrInterrupted: false, tip: '' });
    // R31/R32：`silentAuth` 让 asr 层**不弹自己的 modal/toast**，把原因交给页面自绘整页
    //（chat 页仍走默认：保留系统弹窗，行为不变）
    const ok = await startAsr({ silentAuth: true });
    if (ok) return;
    const failure = getLastAsrFailure();
    if (failure === 'auth-denied') this.openAuth('denied');
    else if (failure === 'auth-system') this.openAuth('system');
    else if (failure === 'privacy') this.openPrivacy();
  },

  // ── R31：麦克风权限三因分流（原型 S10 auth `:962-1004`） ──

  /**
   * 打开权限整页。三因文案与恢复路径**完全不同**（施工图 R31）：
   * - `denied`：用户拒过 ⇒「再按也不会弹窗了」+「去设置打开麦克风」（唯一出路）
   * - `system`：微信本身没有系统麦克风权限 ⇒ 只能去**手机设置**给微信开，页面里给路径
   * - `ok`：刚从设置里打开 ⇒「麦克风已打开」+「按住说 →」
   */
  openAuth(kind: 'denied' | 'system' | 'ok') {
    this.setData({ authOpen: true, authKind: kind, panel: 'none', asrInterrupted: false });
  },

  closeAuth() {
    this.setData({ authOpen: false });
  },

  /** 「去设置打开麦克风」→ openSetting；回来后按 scope.record 现状切到「已打开」态 */
  authGoSetting() {
    wx.openSetting({
      success: (res) => {
        const granted = !!res?.authSetting?.['scope.record'];
        this.setData({ authKind: granted ? 'ok' : 'denied' });
        if (!granted) wx.showToast({ title: '麦克风还没打开', icon: 'none' });
      },
      fail: () => wx.showToast({ title: '打开设置失败，请到手机设置里开启', icon: 'none' }),
    });
  },

  /** 「按住说 →」：关整页回首页，让用户重新按住圆钮（不代按） */
  authRetry() {
    this.setData({ authOpen: false, tip: '按住下面那个圆钮说一次。' });
  },

  /** 权限页「先手动记」：不逼用户开权限，直接给一条能记账的路 */
  authManual() {
    this.setData({ authOpen: false });
    this.goManual();
  },

  // ── R32：隐私授权出口（原型 S10 privacy `:1007-1029`） ──

  /**
   * 平台隐私弹窗被拒后由页面接住。
   *
   * ⚠️ 施工图 §3-3 明确：**保留平台弹窗**（`wx.requirePrivacyAuthorize` 是微信合规口径），
   *    不照原型自绘「同意两件事」页（那会与平台弹窗重复打扰）。这里只补**出口**：
   *    「同意并继续」再走一次平台授权，「不同意，先手动记」直接进手输。
   */
  openPrivacy() {
    this.setData({ privacyOpen: true, panel: 'none', asrInterrupted: false });
  },

  closePrivacy() {
    this.setData({ privacyOpen: false });
  },

  /** 「同意并继续」：再触发一次平台授权（拒绝过就必须由用户主动再点，不能自动重试） */
  async privacyAgree() {
    this.setData({ privacyOpen: false });
    const ok = await startAsr({ silentAuth: true });
    if (!ok && getLastAsrFailure() === 'privacy') {
      wx.showToast({ title: '还是没同意，可以先手动记', icon: 'none' });
    }
  },

  /** 「不同意，先手动记」：直接进手输表单（不逼用户同意，也不让语音入口变成死路） */
  privacyManual() {
    this.setData({ privacyOpen: false });
    this.goManual();
  },

  /**
   * 录音面板「隐私」→ 打开微信隐私协议页（`wx.openPrivacyContract`，2.32.3+）。
   * 老基础库没有该 API：退回本仓协议页 —— 但**不 navigateTo**（守「不新增页面栈」），
   * 改为 toast 指路，避免为一个说明页多开一层。
   */
  openPrivacyDoc() {
    const open = (wx as any).openPrivacyContract;
    if (typeof open === 'function') {
      open({ fail: () => wx.showToast({ title: '隐私说明打开失败', icon: 'none' }) });
      return;
    }
    wx.showToast({ title: '隐私说明见「我的 → 用户协议与隐私」', icon: 'none' });
  },

  /**
   * 按住期间移动：**横向位移为主导**判定弧态（B1 · 2026-12-11 用户拍板）。
   *
   * 改前：`dy = _voiceStartY - clientY; cancelling = dy > CANCEL_DY(60)` —— 只认上滑。
   * 改后：`dx = clientX - _voiceStartX` → `decideVoiceSwipe(dx)`：
   *   · dx ≤ −56（左移超阈值）→ `cancel`：左半弧高亮，松手丢弃这句；
   *   · dx ≥ +32（右移超阈值）→ `accept`：右半弧高亮，松手即提交；
   *   · 中间 → `mid`：两半弧都不亮，松手仍按接受处理（中性 = 接受，微信「松手即发送」心智）。
   * **纵向位移不参与判定**（降级为容差）：手指往上离开屏幕没有明确语义，还容易误取消。
   * 阈值与判定在 `services/voice-gesture.ts`，与 chat 页**引用同一份**，本文件不出现任何数字阈值。
   */
  onVoiceMove(e: WechatMiniprogram.TouchEvent) {
    if (this.data.asrPhase !== 'recording') return;
    const t = e?.touches?.[0];
    const dx = swipeDx(this._voiceStartX, Number(t?.clientX || 0));
    const arc = decideVoiceSwipe(dx);
    if (arc !== this.data.asrArc) this.setData({ asrArc: arc });
  },

  /**
   * 松手：取消态丢弃，否则结束录音并识别 → 文本回填 + 走与手输同一入口。
   *
   * ⚠️ 不能因 `asrPhase !== 'recording'` 就 return —— 首次按下要先走异步授权（preparing），
   * 那 1s 里手指已松；判定必须下沉到 releaseAsr()，否则会留一个没人收尾的录音（2026-10-11 事故）。
   */
  async onVoiceEnd() {
    // B1：只有「左移过阈值」才丢弃；`mid` / `accept` 一律走识别（中性松手 = 接受）
    if (swipeCancels(this.data.asrArc)) {
      cancelAsr();
      this.setData({ panel: 'none', asrArc: 'mid' });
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
      if (failure === 'unconfigured') {
        // R33：服务不可用 → 整页降级态（原型 S9），不是一行 tip
        this.setData({ tip: '语音暂时用不了，先手动记一笔；也可再试一次。' });
        this.openUnavailable();
        return;
      }
      // R29：没听清 → 整页态（改前只有一行 tip，用户看不出「这句到底记没记」）
      this.setData({ tip: '这句没记上，请重说一次或手输。' });
      this.openFail('unclear', '', 0);
      return;
    }

    // 文本回填输入框（可改），再走统一识别入口
    this.setData({ panel: 's3', asrInterrupted: false });
    void this.recognizeText(text);
  },

  /**
   * R12：触摸被系统打断（来电 / 切后台 / 系统收走触摸序列）。
   *
   * 改前是**静默收起**（`panel:'none'` 一句话都不说），用户完全不知道「这句到底记没记」。
   * 现在：录音面板还在（`panel==='s2'`）⇒ 就地盖一层「被打断了 / 这句没记上」，
   * 给「手动记 / 重说」两个出口；不在录音面板时（比如手指还没按上）才直接收。
   *
   * ⚠️ 与「× 取消」**必须分开**：× 是用户显式取消（`onVoiceAbort`，静默收起 + 一句 toast），
   *    打断是系统事件，不能把用户的主动取消也说成「被打断了」。
   * ⚠️ `preparing` 态也要 cancelAsr()：否则首次授权回来会自己开麦（既有行为，保留）。
   */
  onVoiceCancel() {
    const inStage = this.data.panel === 's2';
    if (getAsrState().phase !== 'idle') cancelAsr();
    if (inStage) {
      this.setData({ asrInterrupted: true, asrArc: 'mid' });
      return;
    }
    this.setData({ panel: 'none', asrArc: 'mid' });
  },

  /** R12：录音面板顶部「× 取消」—— 用户显式取消，静默收起（不说「被打断了」） */
  onVoiceAbort() {
    if (getAsrState().phase !== 'idle') cancelAsr();
    this.setData({ panel: 'none', asrArc: 'mid', asrInterrupted: false });
    wx.showToast({ title: '已取消，这句没记', icon: 'none' });
  },

  /** R12：被打断态「手动记」→ 收起面板回手输 */
  interruptManual() {
    this.setData({ panel: 'none', asrInterrupted: false });
    this.goManual();
  },

  /** R12：被打断态「重说」→ 收起面板回输入态（录音要用户重新按住，不能代按） */
  interruptRetry() {
    this.setData({ panel: 'none', asrInterrupted: false, tip: '按住下面那个圆钮说一次。' });
  },

  /** S3 的 ‹：中止本次识别（原型 abortRec → 回 S1 + toast「已取消，这句没记」） */
  abortRecognize() {
    this._abort = true;
    this._runToken += 1; // 丢弃在途 normalize 的回写
    this.setData({ panel: 'none', recognizing: false, asrArc: 'mid' });
    wx.showToast({ title: '已取消，这句没记', icon: 'none' });
  },

  // ── 识别与出卡 ──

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
        // R29：没听清 / 没解析出金额 → 整页态（原型 S7）。页面级 tip 保留作关闭后的兜底。
        this.setData({ recognizing: false, panel: 'none', tip: '没识别出可记的账，请重说一次或手输。' });
        this.openFail('unclear', raw, all.length);
        return;
      }
      const first = entries[0];
      const direction = (first.direction || 'expense') as Direction;
      await this.loadChips(direction);
      if (token !== this._runToken) return;
      // R14 原话 / R17 丢弃数：原话取 rawText 原文；丢弃数从服务层只读旁路读（不进 agentJson）
      const dropped = getLastRuleDropCount();
      const tips: string[] = [];
      if (noAmount > 0) tips.push(`另有 ${noAmount} 笔没说金额，没记`);
      if (dropped > 0) tips.push(`还有 ${dropped} 笔没记`);
      this.setEntries(decorate(entries), {
        recognizing: false,
        panel: 'none',
        draft: result,
        direction,
        drawerOpen: true,
        dirty: false,
        rawText: raw,
        droppedCount: dropped,
        datePickIndex: -1,
        tip: tips.join('；'),
      });
      this.logTiming();
    } catch (err) {
      if (token !== this._runToken) return;
      const code = asFailure(err).code;
      // R30：网络失败 → 网络态整页（与「没听清」分开，恢复路径不同）
      if (code === -1) {
        this.setData({ recognizing: false, panel: 'none', tip: this.failTip(err) });
        this.openFail('offline', raw, 0);
        return;
      }
      // D2：识别阶段同样是「未登录」的早期失败点，给与提交阶段一致的可区分提示
      const msg = code === 4010
        ? '登录已过期，请重新登录；这句没记上，可重说或手输。'
        : code === ERR_NOT_LOGGED_IN
          ? '还没登录，这句没记上；请先点「微信一键登录」再记。'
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

  /**
   * 写 entries 的**唯一入口**：顺手同步两个派生字段，避免「数据变了、按钮态没变」。
   *
   * - R16 `canSubmit`：每笔都「日期已定 + 金额 > 0」才可点
   * - R24 `multiTotalYuan`：多笔合计（单笔留空，金额在主角位）
   *
   * ⚠️ 这里**不再** `decorate()` 一遍：entries 已经是 DecoratedEntry，重装饰会把
   *    `amountInput`（用户正在敲的原文，如 `35.`）按 `amountCents` 重算成 `35.00`，跟用户抢输入。
   */
  setEntries(entries: DecoratedEntry[], extra: Record<string, any> = {}) {
    const canSubmit = entries.length > 0
      && entries.every((e) => e.occurredAtMs != null && e.amountCents != null && e.amountCents > 0);
    const totalCents = entries.reduce((s, e) => s + (e.amountCents || 0), 0);
    this.setData({
      entries,
      canSubmit,
      multiTotalYuan: entries.length > 1 ? centsToYuan(totalCents) : '',
      ...extra,
    });
  },

  /** 切方向 → 重新过滤 chips */
  switchDirection(e: WechatMiniprogram.BaseEvent) {
    const d = String(e.currentTarget.dataset.d) as Direction;
    this.loadChips(d);
    this.setEntries(this.data.entries.map((x) => ({ ...x, direction: d })), { dirty: true });
  },

  /**
   * 抽屉内改金额（R27：空 / 0 / 非法 ⇒ **就地红字 + 描红，不静默忽略**）
   *
   * 改前三件事都是坑：
   *   ① 非法输入**静默忽略**（`if (cents != null)` 才写），用户以为改了、实际没改；
   *   ② 填 `0` 会被当成合法金额（`0 != null`）⇒ 能提交一笔 0 元账；
   *   ③ 清空输入框时 `amountCents` 保持旧值 ⇒ 提交的是**旧金额**，与框里显示不一致。
   * 现在：非法即 `amountCents = null` + `amountErr = true`；提交前由 `canSubmit` 与
   * `confirmSingle` 双重挡住（不落库，也不跳转）。
   */
  editAmount(e: WechatMiniprogram.Input) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const yuan = String(e.detail.value || '').trim();
    const valid = /^\d+(\.\d{1,2})?$/.test(yuan);
    const cents = valid ? Math.round(Number(yuan) * 100) : null;
    const ok = cents != null && cents > 0;
    const entries = this.data.entries.slice();
    entries[i] = {
      ...entries[i],
      amountInput: yuan,               // 保留用户原文（不把 '35.' / '' 改写成 '0.00'）
      amountCents: ok ? cents : null,  // 0 与非法一律 null：不允许 0 元账
      amountErr: !ok,
    };
    this.setEntries(entries, { dirty: true });
  },

  /** R18：备注（可留空，≤30 字）。空串是合法值，不设错误态 */
  editNote(e: WechatMiniprogram.Input) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const note = String(e.detail.value || '').slice(0, NOTE_MAX);
    const entries = this.data.entries.slice();
    entries[i] = { ...entries[i], note, noteText: note };
    this.setEntries(entries, { dirty: true });
  },

  /** R15/R28：点日期行 → 展开/收起该卡的日期候选 */
  toggleDatePick(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    this.setData({ datePickIndex: this.data.datePickIndex === i ? -1 : i });
  },

  /**
   * R15/R28：选日期（今天/昨天/前天，或「就记今天」）。
   * 落库值是**点选那天的 0 点**（本地时区），不是「现在」，也不是当月 1 号。
   * 选完即收起候选，并把该卡的日期态刷成 `day` ⇒ `canSubmit` 随之可点（R16 的解锁路径）。
   */
  pickDate(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const offsetDays = Number(e.currentTarget.dataset.offset || 0);
    const entries = this.data.entries.slice();
    if (!entries[i]) return;
    const ms = localDayMs(offsetDays, TZ);
    entries[i] = reDate({ ...entries[i], occurredAtMs: ms });
    this.setEntries(entries, { dirty: true, datePickIndex: -1 });
  },

  editDirection(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const d = String(e.currentTarget.dataset.d) as Direction;
    const entries = this.data.entries.slice();
    entries[i] = { ...entries[i], direction: d };
    this.setEntries(entries, { dirty: true });
  },

  pickCategory(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const code = String(e.currentTarget.dataset.code || '');
    const entries = this.data.entries.slice();
    // R22：用户手动点过一次，就不再提示「没听出类别」（即使点的是 other —— 那是他的选择）
    entries[i] = {
      ...entries[i],
      categoryCode: code,
      categoryLabel: CATEGORY_LABELS[code] || code,
      categoryUnknown: false,
    };
    this.setEntries(entries, { dirty: true });
  },

  /**
   * 移除一笔（多笔确认 S5）。
   * 20 号 §6.5：删到最后一张时「还有 N 笔没记」那条说明会随列表消失，**必须在这里接住**，
   * 否则用户以为「都删干净了」，而被丢的那几笔从未记账。
   */
  removeEntry(e: WechatMiniprogram.BaseEvent) {
    const i = Number(e.currentTarget.dataset.i || 0);
    const entries = this.data.entries.filter((_, idx) => idx !== i);
    const dropped = this.data.droppedCount;
    const tip = entries.length
      ? this.data.tip
      : (dropped > 0
        ? `都删掉了，没有要记的就不提交空账；另外还有 ${dropped} 笔没记。`
        : '都删掉了，要重说或手输吗？');
    this.setEntries(entries, { dirty: true, tip, datePickIndex: -1 });
  },

  /** 点遮罩：未保存改动 → 二次确认；否则直接关 */
  onMaskTap() {
    if (this.data.dirty) {
      wx.showModal({
        title: '还没记上',
        content: '这笔还没确认，确定放弃吗？可重说或手输。',
        confirmText: '放弃',
        cancelText: '继续改',
        success: (r) => { if (r.confirm) this.closeDrawer(); },
      });
      return;
    }
    this.closeDrawer();
  },

  /** 关抽屉并复位抽屉内的临时态（日期候选/原话/丢弃数都在抽屉里，一起收掉） */
  closeDrawer() {
    this.setData({ drawerOpen: false, dirty: false, datePickIndex: -1, rawText: '', droppedCount: 0 });
  },

  /** 去账目列表 */
  goList() {
    wx.navigateTo({ url: '/packageLedger/pages/ledger/list/list' });
  },

  /** 重说（R19 主行动左侧）：关抽屉回输入态 */
  onResay() {
    this.closeDrawer();
    // R01：重说要能看到圆钮 ⇒ 回首页模式（手输模式里没有 FAB）
    this.setData({ tip: '按住下面那个圆钮说一次，或直接手输。' });
  },

  /** R19：手输由主行动区降为下方文字链（原型 `:687`「改成手动输入」） */
  onManual() {
    this.closeDrawer();
    // R26：手输已是五字段表单，「改成手动输入」必须真的落到那张表单上
    this.goManual();
  },

  /** R20：先不记（原型 `:688`，轻量文字出口，不弹二次确认 —— 它是显式放弃，不是误触） */
  onDiscard() {
    this.closeDrawer();
    this.setData({ tip: '这句没记。想记的时候再说一次或手输。' });
  },

  /**
   * R16/R27：可提交边界的前置拦截文案（说清「差哪一项」，不落到笼统的「这句没记上」）。
   *
   * 为什么按钮已置灰还要挡一层：置灰只挡「点主按钮」这一个入口，挡不住代码里的其他调用路径；
   * 且 `buildCreateEntryDto` 对 `occurredAtMs == null` 是**抛错**（`services/ledger.ts:626`），
   * 抛出来会被 `failTip` 收成「这句没记上」——用户不知道该去哪修。这里先把原因说清。
   */
  blockTip(): string {
    if (this.data.entries.some((e) => e.amountCents == null || e.amountCents <= 0)) return '金额要大于 0';
    if (this.data.entries.some((e) => e.occurredAtMs == null)) return '先选一天，才记得上。';
    return '';
  },

  /** 单笔确认落库 */
  async confirmSingle() {
    const entry = this.data.entries[0];
    if (!entry) return;
    // R16/R27：日期未定 / 金额非法 ⇒ 不落库、不跳转（与主按钮置灰同批，两条缺一不可）
    if (!this.data.canSubmit) {
      this.setData({ tip: this.blockTip() });
      return;
    }
    try {
      const dto = buildCreateEntryDto(entry, this.data.rawText, Date.now());
      await submitSingle(dto);
      wx.showToast({ title: '记上了', icon: 'success' });
      this.closeDrawer();
      // R01：记账落点是**账本首页** —— 记完就地刷新首页，不再 navigateTo 到 list。
      // 改前这里跳 list，会让二级视图（账目/统计）变成记账落点，与 R01 的 IA 相反。
      this.setData({ draft: null, entries: [], canSubmit: false, multiTotalYuan: '' });
      void this.loadHome();
    } catch (err) {
      this.setData({ tip: this.failTip(err) });
    }
  },

  /** 批量确认落库（S5：全部记上 N，1..5 笔；整批失败停留抽屉提示） */
  async confirmBatch() {
    // R16/R27：同上，整批任何一笔不满足就不提交（禁半成功口径）
    if (!this.data.canSubmit) {
      this.setData({ tip: this.blockTip() });
      return;
    }
    try {
      const dto = buildBatchDto(this.data.entries, Date.now()); // 超 5 笔前端前置拦截
      await submitBatch(dto);
      wx.showToast({ title: '全部记上了', icon: 'success' });
      this.closeDrawer();
      // R01：同上，记完回账本首页就地刷新
      this.setData({ draft: null, entries: [], canSubmit: false, multiTotalYuan: '' });
      void this.loadHome();
    } catch (err) {
      // 整批 rollback / 前置拦截 → 停留抽屉，无半成功展示
      this.setData({ tip: this.failTip(err) });
    }
  },

  // ── R29/R30/R33：失败与降级整页态（同页全屏态，**不新增页面栈**，守约束⑤） ──

  /**
   * 打开失败整页态。
   * @param kind   `unclear` 没听清 / `offline` 网络断了（R30：两态恢复路径不同，文案不许混）
   * @param heard  「上次识别到」的原话（R29）；空串时不显示那一段
   * @param noAmount 没解析出金额的笔数（R29 的「不会记成 0 元」说明）
   *
   * ⚠️ 不动 `tip`：页面级红字保留，用户关掉整页态后仍能看到一行兜底提示（也保住既有用例）。
   */
  openFail(kind: 'unclear' | 'offline', heard: string, noAmount: number) {
    this.setData({
      failOpen: true,
      failKind: kind,
      failHeard: String(heard || ''),
      failNoAmount: Number(noAmount) || 0,
      panel: 'none',
      recognizing: false,
    });
  },

  closeFail() {
    this.setData({ failOpen: false });
  },

  /** 失败页「重说」：关整页态，回输入态（录音要用户重新按住，不能代按） */
  failRetry() {
    this.closeFail();
    this.setData({ tip: '按住下面那个圆钮说一次。' });
  },

  /** 失败页「手动记」 */
  failManual() {
    this.closeFail();
    this.goManual();
  },

  /** R33：语音不可用整页（原型 S9）。`voiceState==='off'` 时由 FAB 触发 */
  openUnavailable() {
    this.setData({ unavailableOpen: true, panel: 'none' });
  },

  closeUnavailable() {
    this.setData({ unavailableOpen: false });
  },

  /** R33：「先手动记」出口 */
  unavailableManual() {
    this.closeUnavailable();
    this.goManual();
  },

  failTip(err: unknown): string {
    const e = asFailure(err);
    const code = e.code;
    // D2：本地未登录（无 token，request 层抛 NotLoggedInError）——与「服务端 4010 过期」分开，
    // 提示能直接指向「去登录」，不再落进下面笼统的「这句没记上」。
    if (code === ERR_NOT_LOGGED_IN) return '还没登录，这句没记上；请先点「微信一键登录」再记。';
    if (code === 4010) return '登录已过期，这句没记上；重新登录后请重说或手输。';
    // R30：网络失败单独一句，**不与「没听清」共用**。
    // 原型 `:955` 逐字：「把网络问题说成"环境吵"，用户会一遍遍重说」。
    // 判据：`toApiError` 对 wx.request fail（无 statusCode、无 body.code）归一成 `code = -1`。
    if (code === -1) return '网络断了，这句没记上；连上网络后重说一次，或直接手动记。';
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
