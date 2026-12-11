/**
 * 记账前端服务（L-3 · 300 §3.6 / 305 §4.2 / 303 §6.1）
 *
 * 统一经 utils/request 发请求（Bearer token 由 request() 注入、401 全局兜底），本文件不直接发起底层请求。
 * 接口（apiBase=local.kedouai.com → gateway 8180 → ai-service 6003 / system-service 6004）：
 *   POST /api/ai/ledger/normalize      出卡（纯计算，不落库）
 *   POST /api/ai/ledger/entries        单笔落库（clientId 幂等）
 *   POST /api/ai/ledger/entries/batch  批量落库（1..5 笔、整批回滚，禁半成功）
 *   GET  /api/ai/ledger/entries        列表（id/occurredAtMs = bigint string）
 *   GET  /api/ai/ledger/summary        汇总（groupBy=category|period，period 日桶）
 *   GET  /api/dict/ledger_category     分类 chips（失败回退 CATEGORY_FALLBACK 快照）
 *
 * 口径：rawText 只进 normalize 交叉核对、不进写单 DTO、不进列表出参；id 一律 string（禁 Number）。
 */
import { get, post, request } from '../utils/request';
// R1a：agent 取数（SSE / 超时 / 降级 / 在途互斥都隔离在 ledger-agent.ts，本文件只管切换点）
// 形态 1（`16` §8）：R1 代码全保留，入口由本文件的 `AGENT_ENABLED` 关闭（默认 false ⇒ 走 R2）
import { fetchAgentJson } from './ledger-agent';

// ───────────────────────────── 类型 ─────────────────────────────

export type Direction = 'expense' | 'income';
export type GroupBy = 'category' | 'period';
export type CategoryCode =
  | 'food' | 'transport' | 'shopping' | 'home' | 'fun'
  | 'medical' | 'edu' | 'social' | 'other' | 'salary';

export interface CategoryChip {
  code: string;
  label: string;
  direction: Direction;
  sort: number;
}

export interface DraftEntry {
  direction: Direction | null;
  amountCents: number | null;
  categoryCode: string;
  occurredAtMs: number | null;
  tzOffsetMin?: number;
  note?: string;
  confidence?: number;
  dateRaw?: string;
  timeRaw?: string;
  timePeriod?: string;
  /**
   * 日期是否已解出（后端 `ledger-normalize.ts:975` 出参，**一直在返回、此前前端没声明**）。
   * R15/R16：`occurredAtMs === null` 时用它 + `dateFromFallback` 区分「只到月」与「没识别出来」。
   */
  dateResolved?: boolean;
  /** 日期是否走了 fallback（`ledger-normalize.ts:985` 出参）。true ⇒ 日期没识别准 */
  dateFromFallback?: boolean;
  /** 口述日期/时刻是否在未来（`ledger-normalize.ts:974` 出参；本批不消费，先声明免 as any） */
  future?: boolean;
}

export interface LedgerDraft {
  intent: string;
  entries: DraftEntry[];
  question?: string;
  queryRange?: string;
  confidence?: number;
}

export interface NormalizeResult {
  draft: LedgerDraft;
  warnings: string[];
}

/** 写单 DTO（逐字对齐后端 CreateLedgerEntryDto；无 rawText） */
export interface CreateEntryDto {
  clientId: string;
  direction: Direction;
  amountCents: number;
  categoryCode: string;
  occurredAtMs: number;
  clientTs: number;
  tzOffsetMin: number;
  note: string;
  source: 'manual';
  parsePath: 'rule';
  asrChannel: 'none';
  agentDefId: string;
  modelId: string;
  fallbackUsed: number;
}

export interface BatchDto {
  batchId: string;
  entries: CreateEntryDto[];
}

export interface ListQuery {
  fromMs?: number;
  toMs?: number;
  categoryCode?: string;
  direction?: Direction;
  limit?: number;
  offset?: number;
}

export interface ListItem {
  id: string;
  clientId: string;
  direction: Direction;
  amountCents: number;
  categoryCode: string;
  note: string;
  occurredAtMs: number;
  clientTs: number;
  source: string;
  createdAt?: string;
}

export interface ListResult {
  items: ListItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface SummaryBucket {
  key: string;
  amountCents: number;
  count: number;
}

export interface SummaryResult {
  groupBy: GroupBy;
  fromMs: number;
  toMs: number;
  tzOffsetMin: number;
  totalCents: number;
  count: number;
  buckets: SummaryBucket[];
}

export interface SummaryQuery {
  fromMs: number;
  toMs: number;
  groupBy: GroupBy;
  tzOffsetMin?: number;
}

export interface LedgerApiErrorShape {
  code: number;
  message: string;
  failedIndexes?: number[];
}

// ───────────────────────────── 常量（前端快照） ─────────────────────────────

/** 10 code 快照（305-V20 / 现盘 ledger-normalize.CATEGORY_CODES；fun/edu 字面） */
export const CATEGORY_CODES: CategoryCode[] = [
  'food', 'transport', 'shopping', 'home', 'fun',
  'medical', 'edu', 'social', 'other', 'salary',
];

export const CATEGORY_LABELS: Record<string, string> = {
  food: '餐饮', transport: '交通', shopping: '购物', home: '居家', fun: '娱乐',
  medical: '医疗', edu: '教育', social: '人情', other: '其他', salary: '工资',
};

/** 字典不可用时的内置 chips 快照（9 支出 + 1 收入 salary） */
export const CATEGORY_FALLBACK: CategoryChip[] = CATEGORY_CODES.map((code, i) => ({
  code,
  label: CATEGORY_LABELS[code],
  direction: code === 'salary' ? 'income' : 'expense',
  sort: i + 1,
}));

const MS_MIN = 1_000_000_000_000; // 1e12
const MS_MAX = 4_100_000_000_000; // 4.1e12
const TZ_DEFAULT = 480;
const BATCH_MAX = 5;
/** 规则解析的多笔上限：与 BATCH_MAX 同源（>5 笔在 /entries/batch 会被整批 400） */
const MAX_RULE_ENTRIES = BATCH_MAX;

// ───────────────────────────── R1 开关（形态 1） ─────────────────────────────

/**
 * R1（agent 取数）是否进主路径。**`false` = R1 退出主路径、出卡走 R2 端侧规则**（当前发布态）。
 *
 * ① 依据：`16-档②处置结论-rd-product.md` §8「形态 1 · 代码全保留 + 关入口」+ §10-P1（用户 2026-12-09
 *    按默认授权）；实测见 `13-9750延迟量测-rd-engineer.md` §3.1/§3.2 —— agent `final` 中位 **1983ms**，
 *    且首个 `content_delta` 与 `final` **同毫秒（3/3）** ⇒ 这条链路的流式对 UX **零收益**，
 *    R1 进主路径只会让 99% 的简单句白等约 2 秒（`1983 − 12 ≈ 1971ms`）。
 * ② **开关只在调用方生效**（本文件 `normalizeText` 的切换点）。**绝不**下沉到 `fetchAgentJson` 内部：
 *    下沉会让 `tests/ledger-agent.test.ts` 的 #1/#2/#5/#8 四例全红（它们直接调 `fetchAgentJson`，不经本文件）。
 * ③ 复活条件（同时具备才可打开）：真机 `ASR_p95` 与真机 `t` 到手 → 3s 预算算得过来
 *    （`a + t + normalize + UI ≤ 3000`）→ 或改走 `16` §3 的选项 C（`R2` 空手才问 agent，
 *    须先验「R2 空手 ↔ agent 能解」的重合度）。
 */
export const AGENT_ENABLED = false;

/**
 * 开关的生效值覆盖位（生产恒 `null` ⇒ 恒读 `AGENT_ENABLED`，**只在测试里**被改写）。
 *
 * 为什么需要这一层（形态 1 的测试可行性，见产物 `17` §4）：`AGENT_ENABLED` 是模块级 const，
 * ESM/CommonJS 下都**不可 rebind**，`jest.spyOn` / `jest.mock('../services/ledger')` 也改不了
 * 本模块内部对它的引用；而开/关两条分支都必须有测试覆盖。故留一个显式、生产 no-op 的覆盖位 ——
 * 这比改 `normalizeText` 的公开签名（页面 `recognizeText` 的调用点会被迫改）侵入更小。
 */
let agentEnabledOverride: boolean | null = null;

/** 读当前生效的开关值（`normalizeText` 与页面 `logTiming` 共用同一处判断，不各留一份） */
export function isAgentEnabled(): boolean {
  return agentEnabledOverride === null ? AGENT_ENABLED : agentEnabledOverride;
}

/**
 * 测试专用：临时覆盖开关（传 `null` 恢复读 `AGENT_ENABLED`）。
 * ⚠️ 生产代码零调用 —— `grep -rn "__setAgentEnabledForTest" services/ packageLedger/` 只应命中本定义。
 */
export function __setAgentEnabledForTest(value: boolean | null): void {
  agentEnabledOverride = value;
}

// ───────────────────────────── 纯函数 ─────────────────────────────

/** uuid v4（无第三方依赖；crypto.getRandomValues 可用则用，否则 Math.random 兜底） */
export function uuidV4(): string {
  let bytes: Uint8Array;
  const g = globalThis as any;
  if (g.crypto && typeof g.crypto.getRandomValues === 'function') {
    bytes = g.crypto.getRandomValues(new Uint8Array(16));
  } else {
    bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

/** 元 → 分（整数运算，避免浮点误差；35.29→3529、0.1→10） */
export function yuanToCents(value: number | string): number {
  const s = String(value).trim();
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (m) return Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  return Math.round(Number(value) * 100);
}

/** 分 → 元字符串（展示用，去尾零） */
export function centsToYuan(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** 毫秒量级校验（1e12..4.1e12，整数）；10 位秒值拦截 */
export function isMs(v: number): boolean {
  return Number.isInteger(v) && v >= MS_MIN && v <= MS_MAX;
}

/** bigint string → number（仅展示/格式化用；id 永不做此转换） */
export function bigintStringToNumber(v: string | number): number {
  return typeof v === 'number' ? v : Number(v);
}

/** period 日桶 YYYY-MM-DD（occurredAtMs + tzOffsetMin*60000 → UTC 取日期） */
export function formatPeriodDay(occurredAtMs: number, tzOffsetMin = TZ_DEFAULT): string {
  const d = new Date(occurredAtMs + tzOffsetMin * 60000);
  return d.toISOString().slice(0, 10);
}

/** 字典行（GET /api/dict/ledger_category 出参，未归一；toCategoryChips 的唯一入参形状） */
export interface RawCategoryRow {
  value: string;
  label?: string;
  attrs?: { direction?: string };
  sort?: number;
  enabled?: boolean;
}

/** 字典行 → chips（仅启用项 + 按 attrs.direction 过滤 + sort 升序） */
export function toCategoryChips(
  rows: Array<RawCategoryRow>,
  direction: Direction,
): CategoryChip[] {
  return rows
    .filter((r) => r.enabled !== false)
    .filter((r) => r.attrs?.direction === direction)
    .map((r) => ({
      code: r.value,
      label: r.label || CATEGORY_LABELS[r.value] || r.value,
      direction,
      sort: Number(r.sort ?? 999),
    }))
    .sort((a, b) => a.sort - b.sort);
}

// ───────────────────── 记账规则解析小件（R2 · 06-A1b §3.2/§3.3/§3.4） ─────────────────────
//
// 三条硬约束（卡 R2 的判据，改这里之前先读 06 §3.7）：
//   ① 解析不出 → `amount_cents = null`，**绝不 0**：0 是合法金额、后端不拒收 ⇒ 会出一张 ¥0.00 卡，
//      这正是本卡要消灭的 bug（违反 R03「解析失败不造假」/ S7「不会记成 0 元」）。
//   ② 多笔在**解析阶段**限 5（`MAX_RULE_ENTRIES`）：服务端不截断，端侧不限 → 用户点「全部记上」
//      必然踩 `buildBatchDto` 的 1..5 抛错，一笔也落不了库。
//   ③ 纯同步：本段全部函数体内无异步点、无平台调用、无网络调用（V13），不占 3 秒出卡预算。
//
// 口径同源：金额规则逐条对齐 ledger agent 的 systemPrompt（`agent-def.service.ts:783-799`），
// 因为 R1 落地后本段长期作为**降级位**与 agent 并存（06 §6.3①）。

/** 数字字表：零〇=0、一=1、二两=2、三..九、十=10；`半` 单列（必须紧邻货币单位才生效） */
const CN_DIGIT_VAL: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNIT_VAL: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
/** 中文数字字符集（不含 半：半 参与金额的前提是紧邻货币单位） */
const CN_CHARS = '零〇一二两三四五六七八九十百千万';
const CN_ONLY_RE = new RegExp(`^[${CN_CHARS}]+$`);
const CN_IN_RUN_RE = new RegExp(`[${CN_CHARS}半]`);
/** 一个「数值 token」：阿拉伯数（允许 1-2 位小数）、连续中文数字、或单独的 半 */
const NUM_TOKEN_SRC = `(?:\\d+(?:\\.\\d{1,2})?|[${CN_CHARS}]+|半)`;
/** 连续「数字/中文数字/半」串：用于识别中阿混写与裸中文数字串 */
const NUM_RUN_RE = new RegExp(`[0-9${CN_CHARS}半]+`, 'g');

/** ① 带货币单位：X块 / X元 + 可选「角位」（块后 1 位 = 角；`半` = 5 角） */
const WITH_YUAN_RE = new RegExp(`(${NUM_TOKEN_SRC})\\s*(?:块|元)\\s*(半|[0-9零〇一二两三四五六七八九])?`);
/** ① 带货币单位：Z毛 / Z角（无块/元时按角） */
const WITH_JIAO_RE = new RegExp(`(${NUM_TOKEN_SRC})\\s*(?:毛|角)`);
/** ① 带货币单位：Z分 */
const WITH_FEN_RE = new RegExp(`(${NUM_TOKEN_SRC})\\s*分`);
/** ③ 回落既有阿拉伯正则（行为零回归） */
const ARABIC_AMOUNT_RE = /(\d+(?:\.\d{1,2})?)\s*(?:元|块)?/;

/**
 * 时间表达里的数字必须先「挖掉」再解析金额，否则会串味：
 *   「昨天晚上八点吃饭50」的「八」→ 800 分；「上上周三买菜30」的「三」→ 300 分；
 *   「11月5号交房租」的「11」→ 1100 分。挖成 `·`（不在数字字符集里）比删掉更安全。
 */
const TIME_MASK_RES: RegExp[] = [
  /(?:上上|上|下|这|本)?(?:周|礼拜|星期)[一二三四五六日天]/g,
  new RegExp(`(?:\\d+|[${CN_CHARS}]+)\\s*月(?:\\s*(?:\\d+|[${CN_CHARS}]+)\\s*[号日])?`, 'g'),
  new RegExp(`(?:\\d+|[${CN_CHARS}]+)\\s*[号日]`, 'g'),
  new RegExp(`(?:\\d+|[${CN_CHARS}]+)\\s*天前`, 'g'),
  new RegExp(`(?:凌晨|早上|上午|中午|下午|晚上|夜里)?\\s*(?:\\d+|[${CN_CHARS}]+)\\s*点(?:半|\\d{1,2}|[${CN_CHARS}]+分?)?`, 'g'),
  /前几天|过两天|两三天|前阵子|那阵|发工资那天|五一那阵/g,
];

/** 时段词（进 `time_raw`，**不进** `date_raw`） */
const TIME_PERIOD_SRC = '(?:凌晨|早上|上午|中午|下午|晚上|夜里)';
const TIME_CLOCK_SRC = `(?:\\d+|[${CN_CHARS}]+)\\s*点(?:半|\\d{1,2}|[${CN_CHARS}]+分?)?`;
const TIME_RE = new RegExp(`${TIME_PERIOD_SRC}\\s*(?:${TIME_CLOCK_SRC})?|${TIME_CLOCK_SRC}`);

/**
 * 时间词排除集（06 §3.4-B）：**必须优先判定，命中即返回空串**。
 * 若先做正向匹配，`上上周三` 会被截成 `上周三` —— 差一整周且完全静默（06 §3.6 风险 9）。
 */
const DATE_EXCLUDE_RES: RegExp[] = [
  // 上上周族：上上周N / 上上个周N / 上上礼拜N / 上上个礼拜N / 上上星期N / 上上个星期N / 上上上周X
  // ⚠️「个」必须挂在**三族共用**的位置（`上上个?`），不能只挂在「星期」前：
  //    漏了「周」族会让 `上上个周三` 落到正向匹配被截成裸 `周三`（后端只当本周三解）⇒ 静默差 14 天；
  //    漏了「星期」族会截成 `上个星期天`（后端能解）⇒ 静默差 7 天。
  //    两者都是 06 §3.4-B / §3.6 风险 9 的实际发生（盲测 D1 + D1 残留复核 §八 R-1）。
  /上上个?(?:周|礼拜|星期)[一二三四五六日天]/,
  // `上个周N`：**表外说法**，06 §3.4-B 词表只收录 `上周N` / `上个星期N` / `上礼拜N`，没有 `上个周N`；
  // 按「宁可空不猜」排除（后端裸周规则对 `上个周N` 会因前字是「个」而跳过 → 落今天，
  // 但端侧若把它截成裸 `周日`，反而把「落今天」变成「静默记成本周日」），需回 06 补词表。
  // ⚠️ 只排 `周` 族：`上个星期N` 与 `上周N` 是词表内可解词，必须继续照抄（反向护栏见自测 组 6c）。
  /上个周[一二三四五六日天]/,
  /上上个?月/, // 表外说法（06 只写「上上周族」），按「宁可 null 不猜」一并排除
  /前个(?:星期|礼拜)/,
  /(?:^|[^上])礼拜[一二三四五六日天]/, // 裸「礼拜N」（无「上」前缀）
  /下(?:个)?(?:周|礼拜|星期)[一二三四五六日天]/, // 下周三族：06 词表未收录，后端只会当「本周」解 ⇒ 差一周，宁可不猜
  /前几天|过两天|两三天|前阵子|那阵|发工资那天|五一那阵/,
];

/** 可解词族（06 §3.4-A）：**只识别 + 整串照抄**，不做任何日期换算（occurredAtMs 由后端算） */
const CN_OR_ARABIC = `(?:\\d+|[${CN_CHARS}]+)`;
const DATE_RE = new RegExp(
  [
    '大前天',
    '上个星期[一二三四五六日天]',
    '上礼拜[一二三四五六日天]',
    '上周[一二三四五六日天]',
    '这周[一二三四五六日天]',
    '周[一二三四五六日天]',
    `${CN_OR_ARABIC}月${CN_OR_ARABIC}[号日]`,
    `这个月${CN_OR_ARABIC}[号日]`,
    `上个月${CN_OR_ARABIC}[号日]`,
    '上个月',
    '这个月',
    `${CN_OR_ARABIC}月`,
    '月初',
    '月底',
    `${CN_OR_ARABIC}天前`,
    '今天', '今日', '今儿', '昨天', '前天', '明天', '后天', '刚才', '刚刚', '刚',
  ].join('|'),
);
const BARE_DAY_RE = new RegExp(`(?:\\d+|[${CN_CHARS}]+)\\s*[号日]`);
const MONTH_SCENE_RE = new RegExp(`(?:\\d+|[${CN_CHARS}]+)\\s*月|上个月|这个月`);

/** 强分隔符（逐层切第 1 层） */
const STRONG_SEP_RE = /[，,。；;、]/;
/** 弱连接词（逐层切第 2 层） */
const WEAK_CONNECTOR_RE = /(?:还有|另外|外加|再加|然后|顺便)/;

/** 把时间表达里的数字挖成 `·`（仅供金额解析用，见 TIME_MASK_RES 注释） */
function maskTimeText(text: string): string {
  let out = text;
  TIME_MASK_RES.forEach((re) => { out = out.replace(re, '·'); });
  return out;
}

/** 中文数字串 → 整数（按位累加：十/百/千 进位，万 分段） */
function cnReadInteger(chars: string[]): number {
  let total = 0;
  let section = 0;
  let num = 0;
  chars.forEach((ch) => {
    if (ch in CN_DIGIT_VAL) {
      num = CN_DIGIT_VAL[ch];
      return;
    }
    if (ch in CN_UNIT_VAL) {
      section += (num || 1) * CN_UNIT_VAL[ch];
      num = 0;
      return;
    }
    if (ch === '万') {
      total += (section + num) * 10000;
      section = 0;
      num = 0;
    }
  });
  return total + section + num;
}

/**
 * 中文数字串 → 整数元，含**末位降级三前置**（06 §3.2，最容易写错、错一次差 10 倍）。
 * 三前置必须**同时**满足才降一级：
 *   ① 末位紧邻前字不是「十」；② 末位不在「零」之后；③ 更前面出现过 百/千/万。
 * 降幅 = 末位前**最近一个单位** / 10 → 一百二=120、两千八=2800、一万五=15000、一千二百三=1230。
 */
function cnIntegerYuan(text: string): number {
  const chars = Array.from(text);
  const total = cnReadInteger(chars);
  const last = chars[chars.length - 1];
  if (last == null || !(last in CN_DIGIT_VAL)) return total; // 末位不是数字（如「十块」的十）→ 不降
  const prev = chars[chars.length - 2] || '';
  if (prev === '十' || prev === '零') return total; // 前置 ① / ②
  let unit = 0;
  for (let i = chars.length - 2; i >= 0; i -= 1) {
    const ch = chars[i];
    if (ch === '百' || ch === '千' || ch === '万') {
      unit = ch === '百' ? 100 : ch === '千' ? 1000 : 10000;
      break;
    }
    if (ch === '十') return total; // 最近单位是「十」→ 不降（与前置①同义）
  }
  if (!unit) return total; // 前置 ③ 不满足
  return cnReadInteger(chars.slice(0, -1)) + CN_DIGIT_VAL[last] * (unit / 10);
}

/** 单个数值 token → 元（number）；`半` 仅在紧邻货币单位时由调用方传入 */
function tokenToYuanNum(token: string): number | null {
  const s = String(token || '').trim();
  if (!s) return null;
  if (s === '半') return 0.5;
  if (/^\d+(?:\.\d{1,2})?$/.test(s)) return Number(s);
  if (CN_ONLY_RE.test(s)) return cnIntegerYuan(s);
  return null;
}

/**
 * 中文/阿拉伯金额 → **分**（整数）。`null` = 不解析（**绝不返回 0**）。
 * 三段式骨架（顺序不可换，06 §3.2）：
 *   ① 带货币单位片段（块/元→元；毛/角→角；分→分；`半` 必须紧邻货币单位才生效）
 *   ② 裸中文数字串（按位累加 + 末位降级三前置）
 *   ③ 回落既有阿拉伯正则（保持零回归）
 * 名字沿用 06 §3.1 的 `cnNumToYuan`（"元"指语义单位），返回值统一为「分」，
 * 与 agentJson 的 `amount_cents` 和全部单测口径一致，避免浮点。
 */
export function cnNumToYuan(text: string): number | null {
  const t = maskTimeText(String(text || ''));
  if (!t.trim()) return null;

  // ① 带货币单位片段
  const yuanM = WITH_YUAN_RE.exec(t);
  if (yuanM) {
    const base = tokenToYuanNum(yuanM[1]);
    if (base == null) return null;
    let cents = Math.round(base * 100);
    const sub = yuanM[2];
    if (sub) {
      // 角位字符：`半` = 5 角；阿拉伯 1 位（35块8）；中文 1 位（十五块八）
      const jiao = sub === '半' ? 5 : /^[0-9]$/.test(sub) ? Number(sub) : CN_DIGIT_VAL[sub];
      if (jiao == null) return null;
      cents += jiao * 10; // 角 → 分
    }
    return cents > 0 ? cents : null;
  }
  const jiaoM = WITH_JIAO_RE.exec(t);
  if (jiaoM) {
    const base = tokenToYuanNum(jiaoM[1]);
    if (base == null) return null;
    const cents = Math.round((base * 100) / 10); // 只有毛/角 → 直接按角
    return cents > 0 ? cents : null;
  }
  const fenM = WITH_FEN_RE.exec(t);
  if (fenM) {
    const fen = tokenToYuanNum(fenM[1]);
    if (fen == null) return null;
    const cents = Math.round(fen);
    return cents > 0 ? cents : null;
  }

  // ② 裸中文数字串
  const runs = t.match(NUM_RUN_RE) || [];
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const hasCn = CN_IN_RUN_RE.test(run);
    const hasArabic = /\d/.test(run);
    if (hasCn && hasArabic) return null; // 中阿混写不猜（06 §3.2 #11：三十5）
    if (!hasCn) continue; // 纯阿拉伯 → 交给 ③
    if (run.indexOf('半') >= 0) return null; // 半未紧邻货币单位 → 不参与金额（#10：半斤）
    if (run.length < 2) continue; // 单字裸数字不猜（「记一笔」的「一」不是金额）
    const yuan = cnIntegerYuan(run);
    return yuan > 0 ? yuan * 100 : null;
  }

  // ③ 回落既有阿拉伯正则
  const ar = ARABIC_AMOUNT_RE.exec(t);
  if (ar) {
    const cents = yuanToCents(ar[1]);
    return cents > 0 ? cents : null;
  }
  return null;
}

/** 切句：强分隔符 → 弱连接词；数字串内部绝不切（06 §3.3 规则 3） */
export function splitClauses(text: string): string[] {
  const t = String(text || '');
  if (!t.trim()) return [];
  const out: string[] = [];
  t.split(STRONG_SEP_RE).forEach((part) => {
    part.split(WEAK_CONNECTOR_RE).forEach((piece) => {
      const s = piece.trim();
      if (s) out.push(s);
    });
  });
  return out;
}

/** 取用户原话里的日期片段：可解词整串照抄；命中排除集 → 空串（让后端走 fallback） */
export function extractDateRaw(text: string): string {
  const t = String(text || '');
  if (!t) return '';
  for (let i = 0; i < DATE_EXCLUDE_RES.length; i += 1) {
    if (DATE_EXCLUDE_RES[i].test(t)) return '';
  }
  // 裸日号：N号/N日 前面不是「月」且同句无 N月/上个月/这个月 → 空串
  const day = BARE_DAY_RE.exec(t);
  if (day) {
    const before = t.slice(0, day.index);
    const monthScene = MONTH_SCENE_RE.test(t);
    if (!/月\s*$/.test(before) && !monthScene) return '';
  }
  const m = DATE_RE.exec(t);
  return m ? m[0] : '';
}

/** 取用户原话里的时段/钟点片段（进 `time_raw`，不进 `date_raw`） */
export function extractTimeRaw(text: string): string {
  const m = TIME_RE.exec(String(text || ''));
  return m ? m[0].replace(/\s+/g, '') : '';
}

/** 分类：沿用既有 9 段关键词链（顺序不变）；salary 只在收入方向成立 */
export function classify(text: string, direction: Direction | null = 'expense'): string {
  const t = String(text || '');
  let code = 'other';
  if (/饭|餐|午|晚|食|外卖|咖啡|奶茶|饮/.test(t)) code = 'food';
  else if (/车|地铁|公交|打车|交通|加油|油费/.test(t)) code = 'transport';
  else if (/购物|买|衣服|超市/.test(t)) code = 'shopping';
  else if (/房租|水费|电费|居家|物业/.test(t)) code = 'home';
  else if (/电影|娱乐|游戏|KTV/.test(t)) code = 'fun';
  else if (/医院|药|看病|医疗/.test(t)) code = 'medical';
  else if (/学费|教育|书|培训/.test(t)) code = 'edu';
  else if (/人情|送礼|红包/.test(t)) code = 'social';
  else if (/工资|薪水|收入/.test(t)) code = 'salary';
  if (code === 'salary' && direction !== 'income') code = 'other';
  return code;
}

/**
 * R17（2026-12-11 修复）：规则解析「超 5 笔被丢弃」的段数，**只读旁路**。
 *
 * 为什么用旁路而不是把数塞进 agentJson：`agentJson` 是**发给后端 normalize 的入参契约**
 * （`textToAgentJson` 的产出形状被后端 DTO 校验），加字段属改契约；而丢弃数纯粹是
 * 「端侧解析阶段的内部事实」，后端根本不需要知道。故照 `ledger-agent.ts` 的
 * `getLastAgentTiming()` / `asr.ts` 的 `getLastAsrFailure()` 同款做法，留一个
 * **模块级只读旁路**：写入只在 `textToAgentJson` 内，读取只在页面 `recognizeText` 之后。
 *
 * ⚠️ 语义边界（照实写，别夸大）：单位是**分句段数**（`splitClauses` 的段），不是「确认有金额的笔数」——
 *   被丢的那几段**从未被解析**，所以端侧无法知道它们有没有金额。原型文案用「笔」，
 *   这里跟原型口径（一段≈一笔），但不宣称「这 N 笔都有金额」。
 */
let lastRuleDropCount = 0;

/** 读上一次 `textToAgentJson` 因超 5 笔被丢弃的段数（R17；未解析/未超限时为 0） */
export function getLastRuleDropCount(): number {
  return lastRuleDropCount;
}

/**
 * 文本（手输/语音文本）→ agentJson（rule 解析；无 LLM）。
 * 签名与返回类型不变（`Record<string, unknown>`），`normalizeText` 的调用一行不改。
 * 产出 `{intent, entries[], question}`：每笔 `direction / amount_cents / category_code / date_raw / time_raw / note`。
 */
export function textToAgentJson(rawText: string): Record<string, unknown> {
  const text = String(rawText || '');
  const clauses = splitClauses(text);
  // 空输入兜底：仍产出 1 笔 clarify，避免 entries:[] 撞后端 entries_empty
  const segments = clauses.length ? clauses : [text.trim()];
  // 解析阶段限 5（06 §3.3 规则 3）：多出的段**仍然不进 agentJson**（契约不变），
  // 但 R17 起把丢弃段数记进只读旁路 `lastRuleDropCount`，由页面告知用户「还有 N 笔没记」。
  // 改前这里只有 `kept`，丢多少完全无声 —— 用户以为 6 笔都记上了。
  const kept = segments.slice(0, MAX_RULE_ENTRIES);
  lastRuleDropCount = Math.max(0, segments.length - kept.length);

  let borrowAmbiguous = false;
  const entries = kept.map((seg) => {
    const income = /工资|收入|收到|进账|报销|红包|薪/.test(seg);
    // 借字歧义（06 §3.6 风险 7）：「借 + 我」且无「给/到」→ 不猜方向，整句降 clarify、金额照填
    const borrow = /借/.test(seg) && /我/.test(seg) && !/给|到/.test(seg);
    if (borrow) borrowAmbiguous = true;
    const direction: Direction | null = borrow ? null : income ? 'income' : 'expense';
    return {
      direction,
      amount_cents: cnNumToYuan(seg),
      category_code: classify(seg, direction),
      date_raw: extractDateRaw(seg),
      time_raw: extractTimeRaw(seg),
      note: '',
    };
  });

  const withAmount = entries.filter((e) => e.amount_cents != null).length;
  let intent = 'clarify';
  if (borrowAmbiguous) intent = 'clarify';
  else if (entries.length > 1) intent = withAmount > 0 ? 'multi' : 'clarify';
  else intent = withAmount === 1 ? 'record' : 'clarify';

  return { intent, entries, question: '' };
}

/** 构造单笔写单 DTO（rawText 不出参） */
export function buildCreateEntryDto(
  draft: DraftEntry,
  _rawText: string,
  clientTs: number,
): CreateEntryDto {
  if (!isMs(clientTs)) throw new Error('clientTs 必须是毫秒级 UTC epoch（1e12..4.1e12），10 位秒值会被拒绝');
  if (!draft.direction) throw new Error('direction 未判定，不能写库');
  if (draft.amountCents == null) throw new Error('amountCents 缺失，不能写库');
  if (draft.occurredAtMs == null || !isMs(draft.occurredAtMs)) throw new Error('occurredAtMs 非毫秒量级，不能写库');
  return {
    clientId: uuidV4(),
    direction: draft.direction,
    amountCents: draft.amountCents,
    categoryCode: draft.categoryCode || 'other',
    occurredAtMs: draft.occurredAtMs,
    clientTs,
    tzOffsetMin: draft.tzOffsetMin ?? TZ_DEFAULT,
    note: (draft.note || '').slice(0, 30),
    source: 'manual',
    parsePath: 'rule',
    asrChannel: 'none',
    agentDefId: 'ledger',
    modelId: '',
    fallbackUsed: 0,
  };
}

/** 构造批量 DTO（1..5 笔前端前置拦截；逐笔 clientId 幂等） */
export function buildBatchDto(drafts: DraftEntry[], clientTs: number): BatchDto {
  if (!Array.isArray(drafts) || drafts.length < 1 || drafts.length > BATCH_MAX) {
    throw new Error(`批量记账要求 1..${BATCH_MAX} 笔，当前 ${drafts?.length ?? 0} 笔`);
  }
  return {
    batchId: uuidV4(),
    entries: drafts.map((d) => buildCreateEntryDto(d, '', clientTs)),
  };
}

/**
 * 列表接口「原始」出参形状（服务端 JSON，尚未归一）。
 * 字段一律 `unknown`：服务端可能给 string / number / null / 缺省，归一责任在 normalize* 里，
 * 不在这里替服务端做类型承诺（R4.any 收口：裸 `: any` → 精确形状 + 显式断言，见 23 号产物 §3）。
 */
interface RawListItem {
  id?: unknown;
  clientId?: unknown;
  direction?: unknown;
  amountCents?: unknown;
  categoryCode?: unknown;
  note?: unknown;
  occurredAtMs?: unknown;
  clientTs?: unknown;
  source?: unknown;
  createdAt?: unknown;
}

interface RawListResponse {
  items?: RawListItem[];
  total?: unknown;
  limit?: unknown;
  offset?: unknown;
}

/** 列表响应归一：id 保 string、bigint string→number、剥离 rawText */
export function normalizeListResponse(raw: RawListResponse): ListResult {
  const items: ListItem[] = (raw?.items || []).map((it) => ({
    id: String(it.id), // bigint 序列化为 string，禁 Number(id)
    clientId: String(it.clientId || ''),
    direction: it.direction as Direction,
    amountCents: Number(it.amountCents),
    categoryCode: String(it.categoryCode || 'other'),
    note: String(it.note || ''),
    occurredAtMs: bigintStringToNumber(it.occurredAtMs as string | number),
    clientTs: bigintStringToNumber((it.clientTs ?? it.occurredAtMs) as string | number),
    source: String(it.source || 'manual'),
    createdAt: it.createdAt ? String(it.createdAt) : undefined,
  }));
  return { items, total: Number(raw?.total ?? 0), limit: Number(raw?.limit ?? 20), offset: Number(raw?.offset ?? 0) };
}

/** 汇总接口「原始」出参形状（同 RawListItem 口径：字段 unknown，归一在函数内） */
interface RawSummaryBucket {
  key?: unknown;
  amountCents?: unknown;
  count?: unknown;
}

interface RawSummaryResponse {
  groupBy?: unknown;
  fromMs?: unknown;
  toMs?: unknown;
  tzOffsetMin?: unknown;
  totalCents?: unknown;
  count?: unknown;
  buckets?: RawSummaryBucket[];
}

/** 汇总响应归一：双 groupBy 透传、空桶不补 0 */
export function normalizeSummaryResponse(raw: RawSummaryResponse): SummaryResult {
  const buckets: SummaryBucket[] = (raw?.buckets || []).map((b) => ({
    key: String(b.key),
    amountCents: Number(b.amountCents),
    count: Number(b.count),
  }));
  return {
    groupBy: (raw?.groupBy === 'period' ? 'period' : 'category') as GroupBy,
    fromMs: bigintStringToNumber((raw?.fromMs ?? 0) as string | number),
    toMs: bigintStringToNumber((raw?.toMs ?? 0) as string | number),
    tzOffsetMin: Number(raw?.tzOffsetMin ?? TZ_DEFAULT),
    totalCents: Number(raw?.totalCents ?? 0),
    count: Number(raw?.count ?? 0),
    buckets,
  };
}

// ───────────────────────────── 请求封装 ─────────────────────────────

/**
 * 请求层错误（HTTP 非 2xx / 业务 code!=0 / agent 登录墙）。
 * R1a 起 `ledger-agent.ts` 也要 `new` 它（登录墙 → `code=4010`，**不降级**），故导出。
 */
export class LedgerApiError extends Error implements LedgerApiErrorShape {
  code: number;
  failedIndexes?: number[];
  constructor(code: number, message: string, failedIndexes?: number[]) {
    super(message);
    this.name = 'LedgerApiError';
    this.code = code;
    this.failedIndexes = failedIndexes;
  }
}

/**
 * 请求层 reject 的形状（`utils/request` 抛出来的可能是底层请求 fail（带 statusCode）、
 * 业务信封（带 data.code/data.message）或普通 Error，三者字段都可能缺）。
 * 一律用可选 + unknown 描述，取值处 Number()/String() 兜底 —— 与原来 `any` 的运行时行为逐字等价。
 */
interface ApiErrSource {
  code?: unknown;
  message?: unknown;
  statusCode?: unknown;
  /** 批量落库整批失败时后端回的下标数组（形状未校验，归一在 toApiError） */
  failedIndexes?: unknown;
  data?: ApiErrSource;
}

/** 把 request() 的 reject（HTTP 非 2xx）或业务 code!=0 统一归一 */
function toApiError(e: unknown): LedgerApiError {
  const src = (e && typeof e === 'object' ? e : {}) as ApiErrSource;
  const body = src.data ? src.data : src;
  const code = Number(body.code ?? (src.statusCode ? 5000 : -1));
  const inner = body.data || {};
  const failedIndexes = Array.isArray(inner.failedIndexes)
    ? (inner.failedIndexes as number[])
    : undefined;
  return new LedgerApiError(code, String(body.message || src.message || '请求失败'), failedIndexes);
}

/** 成功信封解包：{code,message,data} → data；code!=0 抛 LedgerApiError */
function unwrap(body: unknown): unknown {
  const env = (body && typeof body === 'object' ? body : {}) as { code?: unknown; data?: unknown };
  if (body && typeof body === 'object' && 'code' in body && Number(env.code) !== 0) {
    throw toApiError(body);
  }
  return env.data !== undefined ? env.data : body;
}

async function callApi<T>(fn: () => Promise<unknown>): Promise<T> {
  try {
    return unwrap(await fn()) as T;
  } catch (e) {
    throw toApiError(e);
  }
}

function queryString(q: Record<string, string | number | undefined | null>): string {
  const parts: string[] = [];
  Object.keys(q).forEach((k) => {
    const v = q[k];
    if (v !== undefined && v !== null && v !== '') parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  });
  return parts.join('&');
}

/**
 * 出卡：文本 → normalize（agentJson + rawText 交叉核对）
 *
 * agentJson 的来源在此**唯一决定**（06 §4.3「切换点」，形态 1 起由 `AGENT_ENABLED` 把门）：
 *   ⓪ `AGENT_ENABLED=false`（**当前发布态**）→ 完全不发 agent 请求，直接 `textToAgentJson`
 *   ① 有 agent final（含坏 JSON）→ 原文照发（**不剥 ```json 围栏**，后端自己剥）
 *   ② 超时 / onError / final 不可用 / 在途互斥 → `textToAgentJson`（R2 降级位）
 * 不做「先出 R2 卡、agent 回来再刷」——卡面在手指下变化是最坏体验，且与 `_runToken` 竞态。
 * 登录墙（`请先登录`）不在这里降级：`fetchAgentJson` 抛 `LedgerApiError(4010)`，由页面 catch 走 401 文案。
 */
export async function normalizeText(input: {
  rawText: string;
  clientTs: number;
  tzOffsetMin?: number;
}): Promise<NormalizeResult> {
  const clientTs = input.clientTs;
  if (!isMs(clientTs)) throw new Error('clientTs 必须是毫秒级 UTC epoch（1e12..4.1e12）');
  // R17：每次出卡前清零，避免上一次的丢弃数串到这一次（agent 路径不调 textToAgentJson，
  // 不在这里清就会一直读到上一次规则解析的旧值）。
  lastRuleDropCount = 0;
  // 开关**只在这里**生效（形态 1）：`false` 时 `fetchAgentJson` 一行不发，SSE / 超时 / 互斥全部不进入
  const fromAgent = isAgentEnabled() ? await fetchAgentJson(input.rawText) : null;
  const agentJson = fromAgent ? fromAgent.rawFinal : JSON.stringify(textToAgentJson(input.rawText));
  return callApi<NormalizeResult>(() =>
    post('/api/ai/ledger/normalize', {
      agentJson,
      rawText: input.rawText,
      clientTs,
      tzOffsetMin: input.tzOffsetMin ?? TZ_DEFAULT,
    }),
  );
}

/** 单笔落库 */
export function submitSingle(dto: CreateEntryDto): Promise<{ id: string; idempotentHit: boolean }> {
  return callApi(() => post('/api/ai/ledger/entries', dto));
}

/** 批量落库（整批失败 reject，带 failedIndexes；禁半成功） */
export function submitBatch(dto: BatchDto): Promise<{ batchId: string; ids: string[]; idempotentHit: boolean }> {
  return callApi(() => post('/api/ai/ledger/entries/batch', dto));
}

/** 列表查询 */
export async function listEntries(q: ListQuery): Promise<ListResult> {
  const qs = queryString({
    fromMs: q.fromMs, toMs: q.toMs, categoryCode: q.categoryCode,
    direction: q.direction, limit: q.limit ?? 20, offset: q.offset ?? 0,
  });
  const raw = await callApi<RawListResponse>(() => get(`/api/ai/ledger/entries?${qs}`));
  return normalizeListResponse(raw);
}

/** 汇总查询 */
export async function fetchSummary(q: SummaryQuery): Promise<SummaryResult> {
  const qs = queryString({
    fromMs: q.fromMs, toMs: q.toMs, groupBy: q.groupBy, tzOffsetMin: q.tzOffsetMin ?? TZ_DEFAULT,
  });
  const raw = await callApi<RawSummaryResponse>(() => get(`/api/ai/ledger/summary?${qs}`));
  return normalizeSummaryResponse(raw);
}

/**
 * 分类 chips：GET /api/dict/ledger_category（C 端只读、登录即可、仅启用项、按 sort 升序）。
 * 失败回退 CATEGORY_FALLBACK 快照（305 §4.2 / V11 弱网降级口径）。
 */
export async function loadCategories(direction: Direction): Promise<CategoryChip[]> {
  try {
    // silent：字典是弱依赖，失败静默回退快照，不弹「网络请求失败」打扰记账主流程（305 §4.3③）
    const rows = await callApi<RawCategoryRow[]>(() => request({ url: '/api/dict/ledger_category', silent: true }));
    if (!Array.isArray(rows) || rows.length === 0) return CATEGORY_FALLBACK.filter((c) => c.direction === direction);
    return toCategoryChips(rows, direction);
  } catch {
    return CATEGORY_FALLBACK.filter((c) => c.direction === direction);
  }
}
