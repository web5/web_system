/**
 * ledger-normalize.ts —— 记账 M0 · 服务端归一化（纯函数）
 *
 * 契约：docs/development/reports/2026-12-07-记账M0-S2-ledger-normalize契约.md
 * 口径真源（只读、已冻结）：
 *   - `11-记账Agent与落地科豆AI-2026-11-27.md` §0.1 M1–M75（权威，覆盖任何相反表述）+ §4 九步
 *   - `78-M0契约实施方案-2026-11-30.md` §2.3 / §2.4（请求与响应契约）
 *   - `82-时间精度评估-2026-11-30.md` §1.1 / §2.1 / §3.2 / §3.3（occurred_at_ms 三段构造）
 *   - `83-时段规则收敛改动单-2026-11-30.md` §1.2（时段 → 档位整点，收敛后唯一一套）
 *   - `14-systemPrompt终稿-ledger-2026-11-27.md` §1【日期】（词表真源）
 *   - `77-落码前置决策包` §3.2（10 个 category_code）
 *
 * 🔴 纯函数约束：无 DB、无网络、无 IO；**不读系统时钟** —— 「现在」只能由入参 `clientTs` 提供。
 *    `clientTs` = 端侧按下录音的 UTC epoch ms（`78` §2.3），也是跨零点基准。
 */

// ───────────────────────────── 类型与常量 ─────────────────────────────

import { LEDGER_FIELD_MAX } from './ledger-field-limits';

/** `77` §3.2：支出 9 个 code（含 other 兜底）+ 收入 1 个 salary = 共 10 个 */
export const CATEGORY_CODES = [
  'food',
  'transport',
  'shopping',
  'home',
  'fun',
  'medical',
  'edu',
  'social',
  'other',
  'salary',
] as const;
export type CategoryCode = (typeof CATEGORY_CODES)[number];

/** 类目中文名，`11` §4 步骤 8「备注空则用类别名」用 */
export const CATEGORY_LABELS: Record<CategoryCode, string> = {
  food: '餐饮',
  transport: '交通',
  shopping: '购物',
  home: '居家',
  fun: '娱乐',
  medical: '医疗',
  edu: '教育',
  social: '人情',
  other: '其他',
  salary: '工资',
};

export type Direction = 'expense' | 'income';
export type LedgerIntent = 'record' | 'multi' | 'query' | 'clarify' | 'not_ledger';
export type DatePrecision = 'day' | 'month' | 'none';
/** 时段档位（draft 中间量，不落库；`82` §2.1） */
export type TimePeriod = 'morning' | 'noon' | 'afternoon' | 'evening' | 'none';

/** `11` M30：0 <= x <= 1e8（分），**闭区间**，`0` 合法 */
export const AMOUNT_MAX_CENTS = 100_000_000;
export const DEFAULT_TZ_OFFSET_MIN = 480;
/**
 * 备注生成上限（`11` §4 步骤 8 的「截断」，`339` 起重定为 30）。
 *
 * 🔴 必须与 DTO `@MaxLength(note)`（`LEDGER_FIELD_MAX.note = 30`）**同值**：
 *    本函数生成的 note 会原样提交给 `POST /ai/ledger/entries`，若这里生成 60 而 DTO 只收 30，
 *    就成了「服务端自己生成超长值 → 被自己的校验拒掉」的自伤。
 *    产品口径依据见 `337`（PRD `00-设计方案.md:133` / 原型 `02-原型稿:858/1422`）。
 */
export const NOTE_MAX_CHARS = LEDGER_FIELD_MAX.note;
/** `11` M74 / `14` §1：日期 fallback 时 confidence 必须 **< 0.6** */
export const DATE_FALLBACK_MAX_CONFIDENCE = 0.5;

const INTENT_WHITELIST: readonly LedgerIntent[] = [
  'record',
  'multi',
  'query',
  'clarify',
  'not_ledger',
];

/**
 * warnings 码表。前 5 个来自 `78` §2.4（文档原样）。
 * 🔴 `amount_out_of_range` 为 S2 新增（越界 / 非整数分），已在契约文档 §7 与产物「遗留」中标注，
 *    需回写 `78` §6 的 warnings 码表。
 */
export type WarningCode =
  | 'amount_missing'
  | 'intent_invalid'
  | 'category_fallback'
  | 'date_unresolved'
  | 'magnitude_mismatch'
  | 'amount_out_of_range';

/**
 * 拒收（S4 映射 4xx）。码表语义即名字，不在此层决定 HTTP 状态。
 *
 * - `amount_missing`：`11` M56 —— `intent=record` 且 `amount_cents=null`
 * - `agent_json_invalid`：`11` §4 步骤 1 —— final 原文取不出 JSON / 解析失败
 * - `direction_missing`：`11` M72 追加（S4 补口）—— `intent=record` 且 `direction=null`
 *   与 `amount_missing` **同规则**（M72 原文：「`record` ❌（与 `amount_cents: null` 同规则）」）。
 * - `entries_empty`：`11` M15/M23 反例 —— `intent=record|multi` 且 `entries` 为空数组。
 *   端侧照 M15 置卡会渲染 0 行空卡（盲测 RC-3 实测：200 + `warnings=[]` + 空 entries）。
 *   ⚠️ 原码表只有前两个，`direction_missing` 在 S4 定义、`entries_empty` 在 S5 修复轮定义，
 *   后两者均需回写 `78` §2.4 码表（`rd-product` 负责）。
 */
export type LedgerNormalizeErrorCode =
  | 'amount_missing'
  | 'agent_json_invalid'
  | 'direction_missing'
  | 'entries_empty';

export class LedgerNormalizeError extends Error {
  readonly code: LedgerNormalizeErrorCode;
  constructor(code: LedgerNormalizeErrorCode) {
    super(code);
    this.name = 'LedgerNormalizeError';
    this.code = code;
  }
}

/** agent 输出的单笔（snake_case，来自 LLM，故一律宽松接收后再校验） */
export interface RawEntry {
  direction?: Direction | null;
  amount_cents?: number | null;
  category_code?: string | null;
  date_raw?: string | null;
  date_precision?: string | null;
  time_raw?: string | null;
  note?: string | null;
  confidence?: number | null;
}

/** agent `final` 的结构化形态（字符串形态另走 parseAgentJson） */
export interface RawAgentPayload {
  intent?: string | null;
  entries?: RawEntry[] | null;
  question?: string | null;
  query_range?: string | null;
  confidence?: number | null;
}

export interface NormalizedEntry {
  direction: Direction | null;
  amountCents: number | null;
  categoryCode: CategoryCode;
  occurredAtMs: number | null;
  tzOffsetMin: number;
  note: string;
  confidence: number;
  future: boolean;
  dateResolved: boolean;
  /** 下面两个为 draft 中间量，供端侧渲染卡面（不落库） */
  dateRaw: string;
  timeRaw: string;
  timePeriod: TimePeriod;
  /** 命中排除集 = true（`11` M74 / M75 0-bis） */
  dateFromFallback: boolean;
}

/** 与 `78` §2.4 的 `data.draft` 逐字对齐 */
export interface LedgerDraft {
  intent: LedgerIntent;
  entries: NormalizedEntry[];
  question: string;
  queryRange: string;
  confidence: number;
}

export interface NormalizeResult {
  draft: LedgerDraft;
  warnings: WarningCode[];
}

export interface NormalizeInput {
  agentJson: string | RawAgentPayload;
  rawText?: string;
  /** 端侧按下录音的 UTC epoch ms —— 唯一的「现在」 */
  clientTs: number;
  tzOffsetMin?: number;
}

// ───────────────────────────── 时间基准工具 ─────────────────────────────
// 全部按「本地日索引」做算术，避免 DST / 边界抖动；本地日索引 = floor((utcMs + tzOffset) / 1day)

const DAY_MS = 86_400_000;

function localDayIndex(utcMs: number, tzOffsetMin: number): number {
  return Math.floor((utcMs + tzOffsetMin * 60_000) / DAY_MS);
}

function dayIndexToYmd(idx: number): { y: number; m: number; d: number } {
  const dt = new Date(idx * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function ymdToDayIndex(y: number, m: number, d: number): number {
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

/** 本地某日 00:00 对应的 UTC ms */
function localMidnightUtcMs(dayIdx: number, tzOffsetMin: number): number {
  return dayIdx * DAY_MS - tzOffsetMin * 60_000;
}

/** 周一为首日：1=周一 … 7=周日（`11` §4「上周三按自然周（周一为首日）反推」） */
function weekdayMonFirst(dayIdx: number): number {
  const jsDay = new Date(dayIdx * DAY_MS).getUTCDay(); // 0=Sun … 6=Sat
  return ((jsDay + 6) % 7) + 1;
}

/** 本地时刻（小时/分钟），用于「当场记」推断时段 */
function localHourMinute(utcMs: number, tzOffsetMin: number): { hh: number; mm: number } {
  const shifted = new Date(utcMs + tzOffsetMin * 60_000);
  return { hh: shifted.getUTCHours(), mm: shifted.getUTCMinutes() };
}

// ───────────────────────────── 词表（`14` §1【日期】） ─────────────────────────────

interface TimePeriodWord {
  word: string;
  period: TimePeriod;
  /** `82` §2.1 落库整点 */
  hour: number;
}

/**
 * `82` §3.3 时段词 → 档位；`11` M75 step 0 要求先剥掉这些词再做后续判定。
 * ⚠️ `夜里` 归 evening、`凌晨` 归 none —— 不许把凌晨并进晚上（否则凌晨 2 点落 19:00 变成未来时间）。
 */
const TIME_PERIOD_WORDS: readonly TimePeriodWord[] = [
  { word: '凌晨', period: 'none', hour: 0 },
  { word: '早上', period: 'morning', hour: 9 },
  { word: '上午', period: 'morning', hour: 9 },
  { word: '中午', period: 'noon', hour: 12 },
  { word: '下午', period: 'afternoon', hour: 15 },
  { word: '晚上', period: 'evening', hour: 19 },
  { word: '夜里', period: 'evening', hour: 19 },
];

/** 日级时基（`14` §1 时基词中能定到某一天的那些） */
const DAY_BASE_WORDS: readonly { word: string; offsetDays: number; future: boolean }[] = [
  { word: '大前天', offsetDays: -3, future: false },
  { word: '前天', offsetDays: -2, future: false },
  { word: '昨天', offsetDays: -1, future: false },
  { word: '今天', offsetDays: 0, future: false },
  // `11` M75 step 3 明写：刚才/刚/刚刚/昨晚 → 落今天
  { word: '刚才', offsetDays: 0, future: false },
  { word: '刚刚', offsetDays: 0, future: false },
  { word: '刚', offsetDays: 0, future: false },
  { word: '昨晚', offsetDays: 0, future: false },
  { word: '明天', offsetDays: 1, future: true },
  { word: '后天', offsetDays: 2, future: true },
];

/** 月级时基（无日号）→ `month`，occurredAtMs=null（`11` M31） */
const MONTH_BASE_WORDS: readonly string[] = ['上个月', '这个月', '月初', '月底'];

const WEEKDAY_CHARS = '一二三四五六日天';

const CN_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function weekdayFromChar(ch: string): number | null {
  if (ch === '日' || ch === '天') return 7;
  const idx = '一二三四五六'.indexOf(ch);
  return idx >= 0 ? idx + 1 : null;
}

/** 解析 1–12 的中文/阿拉伯数字（小时、月、日号够用） */
function parseSmallNumber(s: string): number | null {
  if (!s) return null;
  if (/^[0-9]+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 2 && s[0] === '十' && s[1] in CN_DIGITS) return 10 + CN_DIGITS[s[1]];
  if (s.length === 2 && s[1] === '十' && s[0] in CN_DIGITS) return CN_DIGITS[s[0]] * 10;
  if (s.length === 1 && s in CN_DIGITS) return CN_DIGITS[s];
  return null;
}

const NUM_OR_CN = `(?:[0-9]{1,2}|[零一二两三四五六七八九十]{1,3})`;

// ───────────────────────────── M75 · 日期判定阶梯 ─────────────────────────────

export interface DateResolution {
  dateRaw: string;
  precision: DatePrecision;
  /** 本地日索引；null = 无法/不需要换算到具体某天（月级或 fallback） */
  dayIdx: number | null;
  dateResolved: boolean;
  dateFromFallback: boolean;
  future: boolean;
  period: TimePeriod | null;
  /** 剥时段后的串，仅用于调试与断言 */
  pin: string;
  /** 时段词原文（供 timeRaw 承载） */
  periodWord: string;
  /** 钟点（若口述了） */
  clockHour: number | null;
  clockMinute: number | null;
}

/**
 * `11` M75 step 0：剥时段。
 * 必须先于排除集 —— 时段词可插在排除词中间（`上上周晚上三`），
 * 针对原始串的排除规则会漏判 → 误判成 day → 差一整周且完全静默。
 */
function stripTimePeriods(raw: string): {
  pin: string;
  period: TimePeriod | null;
  periodWord: string;
  periodHour: number | null;
} {
  let pin = raw;
  let period: TimePeriod | null = null;
  let periodWord = '';
  let periodHour: number | null = null;
  for (const p of TIME_PERIOD_WORDS) {
    if (pin.includes(p.word)) {
      pin = pin.split(p.word).join('');
      period = p.period;
      periodWord = p.word;
      periodHour = p.hour;
    }
  }
  return { pin, period, periodWord, periodHour };
}

/**
 * `11` M74 边界锚定：命中词前一字不得是 上/个/今/明/昨/前/后，
 * 后一字不得是 号/日/天。朴素匹配器会从 `上上周三` 里截出 `上周三`。
 */
function hasValidBoundary(text: string, start: number, end: number): boolean {
  const prev = start > 0 ? text[start - 1] : '';
  const next = end < text.length ? text[end] : '';
  if (prev && '上个今明昨前后'.includes(prev)) return false;
  if (next && '号日天'.includes(next)) return false;
  return true;
}

/** 在 text 中找第一个满足边界锚定的出现位置 */
function findAnchored(text: string, needle: string): number {
  let from = 0;
  while (true) {
    const at = text.indexOf(needle, from);
    if (at < 0) return -1;
    if (hasValidBoundary(text, at, at + needle.length)) return at;
    from = at + 1;
  }
}

/** `11` M75 step 0-bis · 排除集（三项族，`14` §1） */
function hitExclusionSet(pin: string): boolean {
  // ① 上上周X / 上上礼拜X / 上上个星期X / 上上上周X
  if (new RegExp(`上上周[${WEEKDAY_CHARS}]`).test(pin)) return true;
  if (new RegExp(`上上礼拜[${WEEKDAY_CHARS}]`).test(pin)) return true;
  if (new RegExp(`上上个星期[${WEEKDAY_CHARS}]`).test(pin)) return true;
  if (new RegExp(`上上上周[${WEEKDAY_CHARS}]`).test(pin)) return true;
  // ② 前个星期X / 前个礼拜X
  if (new RegExp(`前个星期[${WEEKDAY_CHARS}]`).test(pin)) return true;
  if (new RegExp(`前个礼拜[${WEEKDAY_CHARS}]`).test(pin)) return true;
  // ③ 裸 礼拜X（无「上」前缀）
  if (new RegExp(`(?<!上)礼拜[${WEEKDAY_CHARS}]`).test(pin)) return true;
  // ③ 其余显式排除（`14` §1 点名）
  if (/前阵子|前几天|过两天|五一那阵|发工资那天/.test(pin)) return true;
  // ④ 裸 N号：前一字不是「月」，且同句没有 N月 / 上个月 / 这个月
  const bareDay = new RegExp(`${NUM_OR_CN}号`, 'g');
  const hasMonthContext = new RegExp(`${NUM_OR_CN}月`).test(pin) || /上个月|这个月|下个月/.test(pin);
  let m: RegExpExecArray | null;
  while ((m = bareDay.exec(pin)) !== null) {
    const startIdx = m.index;
    const prev = startIdx > 0 ? pin[startIdx - 1] : '';
    if (prev === '月') continue; // 有「月」→ 属 N月N号，不算裸
    if (!hasMonthContext) return true; // 真·裸 N号
  }
  return false;
}

/** `11` M75 step 1 · 日号族 → day */
function matchDayNumberFamily(
  pin: string,
  todayIdx: number,
): { dayIdx: number; matched: boolean } | null {
  const today = dayIndexToYmd(todayIdx);

  // N月N号 / N月N日
  let re = new RegExp(`(${NUM_OR_CN})月(${NUM_OR_CN})[号日]`);
  let m = re.exec(pin);
  if (m) {
    const month = parseSmallNumber(m[1]);
    const day = parseSmallNumber(m[2]);
    if (month && day) return { dayIdx: ymdToDayIndex(today.y, month, day), matched: true };
  }

  // 上个月N号
  re = new RegExp(`上个月(${NUM_OR_CN})[号日]`);
  m = re.exec(pin);
  if (m) {
    const day = parseSmallNumber(m[1]);
    if (day) {
      const prevMonthY = today.m === 1 ? today.y - 1 : today.y;
      const prevMonthM = today.m === 1 ? 12 : today.m - 1;
      return { dayIdx: ymdToDayIndex(prevMonthY, prevMonthM, day), matched: true };
    }
  }

  // 这个月N号
  re = new RegExp(`这个月(${NUM_OR_CN})[号日]`);
  m = re.exec(pin);
  if (m) {
    const day = parseSmallNumber(m[1]);
    if (day) return { dayIdx: ymdToDayIndex(today.y, today.m, day), matched: true };
  }

  // 上周X / 上礼拜X / 上个星期X → 上一个自然周
  re = new RegExp(`(?:上周|上礼拜|上个星期)([${WEEKDAY_CHARS}])`);
  m = re.exec(pin);
  if (m) {
    const wd = weekdayFromChar(m[1]);
    if (wd) {
      const thisMonday = todayIdx - (weekdayMonFirst(todayIdx) - 1);
      return { dayIdx: thisMonday - 7 + (wd - 1), matched: true };
    }
  }

  // 这周X / 本周X → 本自然周
  re = new RegExp(`(?:这周|本周)([${WEEKDAY_CHARS}])`);
  m = re.exec(pin);
  if (m) {
    const wd = weekdayFromChar(m[1]);
    if (wd) {
      const thisMonday = todayIdx - (weekdayMonFirst(todayIdx) - 1);
      return { dayIdx: thisMonday + (wd - 1), matched: true };
    }
  }

  // 裸 周X（无「上/这」前缀，且不是「上周/这周/上上」的一部分）
  re = new RegExp(`周([${WEEKDAY_CHARS}])`, 'g');
  while ((m = re.exec(pin)) !== null) {
    const at = m.index;
    const prev = at > 0 ? pin[at - 1] : '';
    if (prev && '上这下个'.includes(prev)) continue; // 已由上面的族处理
    const wd = weekdayFromChar(m[1]);
    if (wd) {
      const thisMonday = todayIdx - (weekdayMonFirst(todayIdx) - 1);
      return { dayIdx: thisMonday + (wd - 1), matched: true };
    }
  }

  // N天前
  re = new RegExp(`(${NUM_OR_CN})天前`);
  m = re.exec(pin);
  if (m) {
    const n = parseSmallNumber(m[1]);
    if (n !== null) return { dayIdx: todayIdx - n, matched: true };
  }

  return null;
}

/**
 * `11` M75 step 2 · 月级时基（无日号）→ month
 * 只在 step 1（日号族）未命中时才走到这里，故 `N月N号` / `上个月N号` 已在上一步归 day，
 * 此处不再需要负向先行排除日号。`N月` / `上个月` / `这个月` / `月初` / `月底`。
 */
function matchMonthFamily(pin: string): boolean {
  if (MONTH_BASE_WORDS.some((w) => pin.includes(w))) return true;
  return new RegExp(`${NUM_OR_CN}月`).test(pin);
}

/** `11` M75 step 3 · 日级时基 → day */
function matchDayBase(pin: string): { offsetDays: number; future: boolean } | null {
  // 最长优先（M60）：大前天 > 前天，刚刚 > 刚
  const sorted = [...DAY_BASE_WORDS].sort((a, b) => b.word.length - a.word.length);
  for (const w of sorted) {
    const at = findAnchored(pin, w.word);
    if (at >= 0) {
      // 边界锚定：后一字不得是「号/日/天」已由 findAnchored 处理；
      // 另外「今天」不得被「明天」等误配 —— 由最长优先 + 整词锚定保证
      return { offsetDays: w.offsetDays, future: w.future };
    }
  }
  return null;
}

/** 口述钟点（`82` §3.2 步骤 1）：X点 / X点半 / X点20 */
function parseClock(
  pin: string,
  period: TimePeriod | null,
): { hour: number; minute: number } | null {
  const re = new RegExp(`(${NUM_OR_CN})\\s*点\\s*(半|[0-9]{1,2}|[零一二两三四五六七八九十]{1,3})?`);
  const m = re.exec(pin);
  if (!m) return null;
  let hour = parseSmallNumber(m[1]);
  if (hour === null || hour > 24) return null;
  let minute = 0;
  const tail = m[2];
  if (tail === '半') minute = 30;
  else if (tail) {
    const mm = parseSmallNumber(tail.replace(/分$/, ''));
    if (mm !== null && mm < 60) minute = mm;
  }
  // 时段前缀折算 24h —— **按 period 分四支，互斥且穷尽**（`82` §2.1 档位整点：
  // morning 9 / noon 12 / afternoon 15 / evening 19 / none 0）。
  // 三族对应：支2=P12、支3=P11、支4=B4；支1 无缺陷但必须留作回归锚
  // （`下午十二点` 与 `晚上十二点` 同为 hour=12、答案相反，合并写必连累）。
  if (period === 'afternoon') {
    // 支1 · 回归锚：下午一点 → 13:00；下午十二点 → 12:00（不折）
    if (hour < 12) hour += 12;
  } else if (period === 'evening') {
    // 支2 · P12：晚上十二点 → 00:00（12 点归 0，**不是** +12）；晚上零点 → 00:00
    if (hour >= 1 && hour < 12) hour += 12;
    else if (hour === 12) hour = 0;
  } else if (period === 'noon') {
    // 支3 · P11：中午一点 → 13:00（只折「+12 后仍落在下午」的 1–6 点）
    if (hour >= 1 && hour <= 6) hour += 12;
  } else if (period === 'none') {
    // 支4 · B4：凌晨十二点 → 00:00
    if (hour === 12) hour = 0;
  }
  // morning 与 null（无时段词）：不折算
  if (hour > 23) return null;
  return { hour, minute };
}

/**
 * `82` §2.1：某个本地时刻落在哪个档（用于「当场记」推断 / 卡面档位反推）。
 *
 * 🔴 B1（07 §2.1）：入参必须是**小时 + 分钟**，内部换成本地当日分钟数再判档。
 *    旧实现签名是 `hh: number` 却把边界写成 `13.5`（半小时）—— `getUTCHours()` 恒为整数，
 *    `hh < 13.5` 对 `hh=13` 恒真 ⇒ `[13:30,14:00)` 结构性并入 noon（分支不可达），
 *    不是精度损失而是单位错位。分界真源 `82` §2.1 / §6 V6：`11:00` / `13:30` / `18:00` / `06:00`，左闭右开。
 */
function periodOfHour(hh: number, mm = 0): { period: TimePeriod; hour: number } {
  const t = hh * 60 + mm; // 本地当日分钟数
  if (t >= 360 && t < 660) return { period: 'morning', hour: 9 }; // [06:00,11:00)
  if (t >= 660 && t < 810) return { period: 'noon', hour: 12 }; // [11:00,13:30)
  if (t >= 810 && t < 1080) return { period: 'afternoon', hour: 15 }; // [13:30,18:00)
  if (t >= 1080 && t < 1440) return { period: 'evening', hour: 19 }; // [18:00,24:00)
  return { period: 'none', hour: 0 }; // [00:00,06:00) 归凌晨（none）
}

/**
 * `11` M75 主阶梯 —— **顺序不可交换**：
 *   0 剥时段 → 0-bis 排除集 → 1 日号族 → 2 月级时基 → 3 日级时基 → 4 纯时段 → 5 都没有
 *
 * 🔴 解析用 `pin`（剥过时段），`dateRaw` 回填用原始整串 `raw` —— 两者不是同一个变量（M75）。
 */
export function resolveDate(
  raw: string,
  clientTs: number,
  tzOffsetMin: number,
): DateResolution {
  const todayIdx = localDayIndex(clientTs, tzOffsetMin);
  const text = (raw ?? '').trim();

  // step 0 · 剥时段（必须先于排除集）
  const { pin, period, periodWord } = stripTimePeriods(text);

  const base: DateResolution = {
    dateRaw: '',
    precision: 'none',
    dayIdx: null,
    dateResolved: true,
    dateFromFallback: false,
    future: false,
    period,
    pin,
    periodWord,
    clockHour: null,
    clockMinute: null,
  };

  if (!text) {
    // step 5 · 都没有：落今天，不弹「日期没听清」
    return { ...base, dayIdx: todayIdx, dateResolved: true };
  }

  // step 0-bis · 排除集（在 pin 上判，必须先于日号族）
  if (hitExclusionSet(pin)) {
    return {
      ...base,
      dateRaw: '',
      precision: 'none',
      dayIdx: todayIdx,
      dateResolved: false,
      dateFromFallback: true,
    };
  }

  // step 1 · 日号族
  const dayHit = matchDayNumberFamily(pin, todayIdx);
  if (dayHit) {
    return {
      ...base,
      dateRaw: text, // M75：照抄原始整串
      precision: 'day',
      dayIdx: dayHit.dayIdx,
      dateResolved: true,
    };
  }

  // step 2 · 月级时基（无日号）→ month
  if (matchMonthFamily(pin)) {
    return {
      ...base,
      dateRaw: text,
      precision: 'month',
      dayIdx: null, // M31：月级不落具体某天
      dateResolved: true,
    };
  }

  // step 3 · 日级时基
  const dayBase = matchDayBase(pin);
  if (dayBase) {
    const clock = parseClock(pin, period);
    return {
      ...base,
      dateRaw: text,
      precision: 'day',
      dayIdx: todayIdx + dayBase.offsetDays,
      future: dayBase.future,
      dateResolved: true,
      clockHour: clock ? clock.hour : null,
      clockMinute: clock ? clock.minute : null,
    };
  }

  // step 3-bis · 有钟点但无时基（如「三点半打车」）→ 落今天
  const clockOnly = parseClock(pin, period);
  if (clockOnly) {
    return {
      ...base,
      dateRaw: text,
      precision: 'day',
      dayIdx: todayIdx,
      dateResolved: true,
      clockHour: clockOnly.hour,
      clockMinute: clockOnly.minute,
    };
  }

  // step 4 · 纯时段（无任何时基与日号）：结果本来就是正确的今天，不弹「日期没听清」
  if (period) {
    return {
      ...base,
      dateRaw: '',
      precision: 'none',
      dayIdx: todayIdx,
      dateResolved: true,
      dateFromFallback: false,
    };
  }

  // step 5 · 都没有
  return { ...base, dateRaw: '', precision: 'none', dayIdx: todayIdx, dateResolved: true };
}

/**
 * `82` §3.2 / `83` §1.2：occurred_at_ms 三段构造。
 * 优先级：钟点 > 时段 > 当场推断 > 无。
 *
 * 🔴 C1 决策（2026-12-07，用户定「甲」，见 C1-C2-决策记录.md）：
 *   `occurred_at_ms` **不晚于 clientTs 即可，不必等于**。若钟点/时段整点 **> clientTs**
 *   （基准时刻早于用户口述时刻）→ 落**该日 00:00** + `timePeriod='none'` + `future=true`，
 *   **不再 clamp 到 clientTs**。理由：`82` §2.1「宁可不显示时段，也不硬塞」——
 *   旧实现 clamp 成 12:27 却仍标 evening，时间与档位**内部矛盾**。
 *
 * 🔴 自洽由构造保证：`timePeriod` 一律由**最终 occurredAtMs 的时分反推**（不是与时刻并行赋值），
 *   因此不可能再出现「落 12:27 却标 evening」这类不一致。
 */
export function buildOccurredAtMs(
  res: DateResolution,
  clientTs: number,
  tzOffsetMin: number,
): { occurredAtMs: number | null; timePeriod: TimePeriod; future: boolean } {
  // 月级：不落具体某天（M31）
  if (res.precision === 'month' || res.dayIdx === null) {
    return { occurredAtMs: null, timePeriod: 'none', future: false };
  }

  const midnight = localMidnightUtcMs(res.dayIdx, tzOffsetMin);
  const todayIdx = localDayIndex(clientTs, tzOffsetMin);

  /**
   * 档位一律由**最终时刻**反推（`82` §1.3「账本从时分反推档位」按区间判，不按整点相等判），
   * 保证 `timePeriod` 与 `occurredAtMs` 不可能内部矛盾。
   */
  const periodAt = (ms: number): TimePeriod => {
    const { hh, mm } = localHourMinute(ms, tzOffsetMin);
    return periodOfHour(hh, mm).period;
  };

  /**
   * 收尾 A · **口述路径**（步骤 1 钟点 / 步骤 2 时段）：值来自用户的话。
   * C1 甲：口述时刻晚于 clientTs → 不造未来时间、也不硬塞时段 → 该日 00:00 + none + future=true。
   */
  const settleDeclared = (
    wantedMs: number,
  ): { occurredAtMs: number; timePeriod: TimePeriod; future: boolean } => {
    // 档位由最终时刻反推（`periodAt` 内部带 mm 判档 —— B1：13:30–13:59 不得再落 noon）
    if (wantedMs > clientTs) {
      return { occurredAtMs: midnight, timePeriod: 'none', future: true };
    }
    return { occurredAtMs: wantedMs, timePeriod: periodAt(wantedMs), future: false };
  };

  // ① 有钟点（口述）
  if (res.clockHour !== null) {
    return settleDeclared(midnight + res.clockHour * 3_600_000 + (res.clockMinute ?? 0) * 60_000);
  }

  // ② 有时段（口述；`82` §2.1 档位代表整点）
  if (res.period) {
    const hour =
      res.period === 'morning'
        ? 9
        : res.period === 'noon'
          ? 12
          : res.period === 'afternoon'
            ? 15
            : res.period === 'evening'
              ? 19
              : 0;
    return settleDeclared(midnight + hour * 3_600_000);
  }

  /**
   * ③ 都没有：当场记 → 用 `clientTs` 所属档推断。
   *
   * 🔴 B2（07 §5.1 / §5.1-bis，用户拍板「甲」）：这条路径**不能**复用 `settleDeclared`。
   *    语义差别：路径①②的输入是用户的话，越界要按 C1 降级；路径③的输入是**我们自己从
   *    `clientTs` 推出来的猜测**，"wantedMs > clientTs" 只是「代表整点还没到」，
   *    不代表这是一笔未来账。因此：
   *    - **B2b 甲**：`occurredAtMs = Math.min(代表整点, clientTs)`（12:27 自动退化为文档原值
   *      12:00；11:30 → 11:30；06:30 → 06:30；13:44 → 13:44）；
   *    - **B2a**：`future` 恒 `false` —— 推断值由 `clientTs` 派生，不可能"还没到"。
   */
  if (res.dayIdx === todayIdx) {
    const { hh, mm } = localHourMinute(clientTs, tzOffsetMin);
    const inferred = periodOfHour(hh, mm);
    if (inferred.period !== 'none') {
      const representativeMs = midnight + inferred.hour * 3_600_000;
      const occurredAtMs = Math.min(representativeMs, clientTs);
      return { occurredAtMs, timePeriod: periodAt(occurredAtMs), future: false };
    }
  }
  return { occurredAtMs: midnight, timePeriod: 'none', future: false };
}

// ───────────────────────────── 金额（M25 / M30 / M56） ─────────────────────────────

export type AmountCheck =
  | { kind: 'valid'; value: number }
  | { kind: 'missing' }
  | { kind: 'out_of_range' };

/**
 * 🔴 **先判 `null` 再判范围**（`11` M25）—— 顺序反了会把 null 当 0 或当越界丢掉。
 * `0` 是合法金额（M25/M30）；范围闭区间 `0 <= x <= 1e8`。
 */
export function checkAmountCents(v: unknown): AmountCheck {
  if (v === null || v === undefined) return { kind: 'missing' };
  if (typeof v !== 'number' || !Number.isInteger(v)) return { kind: 'out_of_range' };
  if (v < 0 || v > AMOUNT_MAX_CENTS) return { kind: 'out_of_range' };
  return { kind: 'valid', value: v };
}

// ───────────────────────────── 其它字段 ─────────────────────────────

export function normalizeCategoryCode(v: unknown): { code: CategoryCode; fellBack: boolean } {
  if (typeof v === 'string' && (CATEGORY_CODES as readonly string[]).includes(v)) {
    return { code: v as CategoryCode, fellBack: false };
  }
  return { code: 'other', fellBack: true };
}

function clampConfidence(v: unknown, fallback = 0.5): number {
  if (typeof v !== 'number' || Number.isNaN(v)) return fallback;
  return Math.min(1, Math.max(0, v));
}

function truncateChars(s: string, max: number): string {
  const arr = Array.from(s); // 按码点，避免切坏 emoji/中文
  return arr.length <= max ? s : arr.slice(0, max).join('');
}

/** `11` §4 步骤 1：兼容 ```json 围栏与前后杂字（取首个 `{` 到末个 `}`） */
export function parseAgentJson(raw: string): RawAgentPayload {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  const slice = first >= 0 && last > first ? raw.slice(first, last + 1) : raw;
  try {
    return JSON.parse(slice) as RawAgentPayload;
  } catch {
    throw new LedgerNormalizeError('agent_json_invalid');
  }
}

/**
 * 时间通道（`82` §3.1 / §3.2）
 *
 * `82` §3.1 明写 `time_raw` = 「用户原话的时间片段，原样照抄」，且**用途扩大**为
 * 「服务端解析 `occurred_at_ms` 时分的**输入源之一**」；§3.2 步骤 1/2 的输入明列
 * `time_raw`。因此：`time_raw` 与 `date_raw` **共存、各有其职，谁都不替代谁**。
 */
export interface TimeChannel {
  clockHour: number | null;
  clockMinute: number | null;
  period: TimePeriod | null;
  /** 承载该时段/钟点的原词（供卡面回显） */
  periodWord: string;
  /** 命中的来源：`time_raw` 优先，其次 `date_raw`（M75 T1/T2 内嵌时段仍有效） */
  source: 'time_raw' | 'date_raw' | 'none';
}

/**
 * `82` §3.2 步骤 1 → 2 →（无）：**钟点 > 时段**，`time_raw` 优先于 `date_raw`。
 *
 * 🔴 修复的缺口：旧实现只读 `date_raw`，`time_raw` 这条入口**完全没接**，
 *    且构造 `occurred_at_ms` 时把输出 `timeRaw` 覆写成从 `date_raw` 剥出的时段
 *    → 「`time_raw="晚上八点"`」既不生效、又被吃掉（盲测 RC-1）。
 */
export function resolveTimeChannel(timeRaw: string, dateRes: DateResolution): TimeChannel {
  const t = typeof timeRaw === 'string' ? timeRaw.trim() : '';

  if (t) {
    const { period, periodWord } = stripTimePeriods(t);
    // 步骤 1：time_raw 能解析出钟点（含 下午/晚上 前缀折算 24h）
    const clock = parseClock(t, period);
    if (clock) {
      return {
        clockHour: clock.hour,
        clockMinute: clock.minute,
        period: null,
        periodWord,
        source: 'time_raw',
      };
    }
    // 步骤 2：time_raw 只有时段
    if (period) {
      return { clockHour: null, clockMinute: null, period, periodWord, source: 'time_raw' };
    }
  }

  // 回落：`date_raw` 内嵌的钟点/时段（M75 T1/T2/T3 承载规则不变）
  if (dateRes.clockHour !== null) {
    return {
      clockHour: dateRes.clockHour,
      clockMinute: dateRes.clockMinute,
      period: null,
      periodWord: dateRes.periodWord,
      source: 'date_raw',
    };
  }
  if (dateRes.period) {
    return {
      clockHour: null,
      clockMinute: null,
      period: dateRes.period,
      periodWord: dateRes.periodWord,
      source: 'date_raw',
    };
  }
  return { clockHour: null, clockMinute: null, period: null, periodWord: '', source: 'none' };
}

// ───────────────────────────── 主函数 ─────────────────────────────

export function normalizeLedger(input: NormalizeInput): NormalizeResult {
  const tzOffsetMin = input.tzOffsetMin ?? DEFAULT_TZ_OFFSET_MIN;
  const clientTs = input.clientTs;
  const warnings: WarningCode[] = [];

  const payload: RawAgentPayload =
    typeof input.agentJson === 'string' ? parseAgentJson(input.agentJson) : input.agentJson;

  // `11` §4 步骤 2：intent 白名单外 → 按 clarify + warning
  let intent: LedgerIntent = INTENT_WHITELIST.includes(payload.intent as LedgerIntent)
    ? (payload.intent as LedgerIntent)
    : 'clarify';
  if (intent !== payload.intent) warnings.push('intent_invalid');

  const rawEntries = Array.isArray(payload.entries) ? payload.entries : [];
  const entries: NormalizedEntry[] = [];

  for (const raw of rawEntries) {
    // ── 金额：先判 null 再判范围（M25）
    const amount = checkAmountCents(raw?.amount_cents);
    if (amount.kind === 'missing') {
      if (intent === 'record') {
        // `11` M56：record + amount_cents=null 属**非法输出**，整条拒收（S4 映射 4xx）
        throw new LedgerNormalizeError('amount_missing');
      }
      warnings.push('amount_missing');
    } else if (amount.kind === 'out_of_range') {
      // `11` §4 步骤 3：非 null 越界 → 该笔降级 clarify
      warnings.push('amount_out_of_range');
    }

    // ── 方向（M43 / M72）
    const rawDirection = raw?.direction ?? null;
    if (rawDirection !== null && rawDirection !== 'expense' && rawDirection !== 'income') {
      // 值域外一律当「未判定」
      if (intent === 'record' || intent === 'multi') intent = 'clarify';
    } else if (rawDirection === null && (intent === 'record' || intent === 'multi')) {
      // M72：record ❌、multi ❌（确认卡没有方向切换入口）→ 整句降级 clarify
      intent = 'clarify';
    }
    const direction: Direction | null =
      rawDirection === 'expense' || rawDirection === 'income' ? rawDirection : null;

    // ── 类别（`77` §3.2）
    const cat = normalizeCategoryCode(raw?.category_code);
    let categoryCode = cat.code;
    if (cat.fellBack) warnings.push('category_fallback');
    // salary 仅 income
    if (categoryCode === 'salary' && direction !== 'income') {
      categoryCode = 'other';
      warnings.push('category_fallback');
    }

    // ── 日期（M75 阶梯）→ 时间通道（`82` §3.2：time_raw 优先）→ occurred_at_ms（C1）
    const dateRes = resolveDate(String(raw?.date_raw ?? ''), clientTs, tzOffsetMin);
    const timeRawInput = typeof raw?.time_raw === 'string' ? raw.time_raw.trim() : '';
    const ch = resolveTimeChannel(timeRawInput, dateRes);
    // 用「时间通道」覆盖 dateRes 里的钟点/时段字段后再构造时刻：
    // 钟点 > 时段 >（当场推断/无），`82` §3.2「前者存在则后者全部不参与」
    const effectiveRes: DateResolution = {
      ...dateRes,
      clockHour: ch.clockHour,
      clockMinute: ch.clockMinute,
      period: ch.period,
      periodWord: ch.periodWord,
    };
    const { occurredAtMs, timePeriod, future: futureFromTime } = buildOccurredAtMs(
      effectiveRes,
      clientTs,
      tzOffsetMin,
    );
    if (dateRes.dateFromFallback) warnings.push('date_unresolved');
    // `78` §2.4：future = 换算结果 > 今天；C1 追加：口述时刻晚于 clientTs 也是 future
    const todayIdx = localDayIndex(clientTs, tzOffsetMin);
    const future = (dateRes.dayIdx !== null && dateRes.dayIdx > todayIdx) || futureFromTime;

    // ── 置信度：日期 fallback 必须 < 0.6（M74）
    let confidence = clampConfidence(raw?.confidence);
    if (dateRes.dateFromFallback) {
      confidence = Math.min(confidence, DATE_FALLBACK_MAX_CONFIDENCE);
    }

    // ── 备注：截断 30 字符（`339`；与 DTO `LEDGER_FIELD_MAX.note` 同值）；空则用类目中文名（`11` §4 步骤 8）
    const rawNote = typeof raw?.note === 'string' ? raw.note.trim() : '';
    const note = truncateChars(rawNote || CATEGORY_LABELS[categoryCode], NOTE_MAX_CHARS);

    entries.push({
      direction,
      amountCents: amount.kind === 'valid' ? amount.value : null,
      categoryCode,
      occurredAtMs,
      tzOffsetMin,
      note,
      confidence,
      future,
      dateResolved: dateRes.dateResolved,
      dateRaw: dateRes.dateRaw,
      // `82` §3.1：`time_raw` 是**用户原话原样照抄**，有就照抄，不得被 date_raw 剥出的时段覆写；
      // 只有用户没说时间时才回退到从 date_raw 解析出的时段词（供卡面显示形态判定）
      timeRaw:
        timeRawInput ||
        (ch.clockHour !== null
          ? `${ch.clockHour}点${ch.clockMinute ? `${ch.clockMinute}分` : ''}`
          : ch.periodWord),
      timePeriod,
      dateFromFallback: dateRes.dateFromFallback,
    });
  }

  // 越界/非法方向导致降级后，record 语义已不成立：若曾要求 record 而 entries 有缺失金额，仍需 clarify
  if (intent === 'record' && entries.some((e) => e.amountCents === null)) {
    // 理论上不会走到（record+null 已在循环内抛错），保留兜底降级
    intent = 'clarify';
    if (!warnings.includes('amount_missing')) warnings.push('amount_missing');
  }

  return {
    draft: {
      intent,
      entries,
      question: typeof payload.question === 'string' ? payload.question : '',
      queryRange: typeof payload.query_range === 'string' ? payload.query_range : '',
      confidence: clampConfidence(payload.confidence),
    },
    warnings: dedupe(warnings),
  };
}

function dedupe<T>(arr: T[]): T[] {
  return Array.from(new Set(arr));
}
