/**
 * 记账 agent 取数（卡 R1a · `06-A1b实施方案` §4 / §10.2）
 *
 * 职责：`rawText` → 真实 ledger agent 的 final 文本 → 轻量预检 → 尽力 parse → 交给 `normalizeText`
 *      作为 `agentJson`（**字符串主形态**，```json 围栏不剥，交后端 `ledger-normalize.ts` 判）。
 *
 * 为什么单独一个文件（§4.1 第 1 项）：
 *   SSE / 超时 / 降级 / 互斥全部隔离在此，`ledger.ts` 保持 DTO + 规则职责；单测只 mock
 *   `createAgentApi` 一个接缝，不真发网。
 *
 * 三条硬约束（§4.2 读源码得出，**不能靠改 `agent-stream.ts` 绕过**）：
 *   ① `requestAgentStream(...)` 返回 **void**、`wx.request` 的 task 不暴露 ⇒ **无法 abort**
 *      ⇒ 必须自设超时 + `settled` 旗（防「超时后 late final 二次 resolve」，§4.7 风险 3）。
 *   ② 底层超时是 5 分钟（`agent-stream.ts:475`，为多步编排设的）⇒ 记账必须自设 `AGENT_TIMEOUT_MS`。
 *   ③ 同一时刻只允许一条 SSE 在途（`_agentInFlight`）：用户连说 5 句时，后 4 句直接走 R2，
 *      不再各发一条「2.5s 后被逻辑放弃但底层仍在飞」的请求（§4.4 / §4.7 风险 2）。
 *
 * 兜底矩阵（§4.3，9 行）在本文件的落点：
 *   #1 超时 → `settled(null)` + `degraded='timeout'`；#2 onError → `degraded='error'`（不 toast）；
 *   #3 `请先登录` → 直接抛 `LedgerApiError(4010)`（**不降级**，交给页面现有 401 文案）；
 *      文案族 = `请先登录|登录已过期|未登录|unauthorized|(HTTP 401)`（**括号形态**，见 `LOGIN_ERR_RE`）；
 *      其它任何 onError（含文案里夹带 `401` 的 500 / 字段校验错）一律降级（V18）；
 *   #4/#5 final 空 / 无 `{` → 降级；#6 有 `{` 但 parse 失败 → **原文照发**（`payload=null`, `degraded=null`）；
 *   #7 `entries` 非数组 / 空 → 降级；#8 字段类型错 → 端侧不纠正，原样送后端；#9 流中断 → 只能靠超时。
 *
 * ⚠️ `degraded='error'` 同时覆盖「流报错」与「final 不可用（空 / 无 `{` / `entries` 空）」两类：
 *   对页面而言两者都是「这次 agent 没给可用结果、走了 R2」，`fallback=error` 只用于定位，不再细分。
 */
import { createAgentApi } from './agent-stream';
import { LedgerApiError } from './ledger';

/**
 * agent 段的止损超时（ms）。
 *
 * 06 §4.3 初值；待台账 9750 量测后按 §5.5 公式修正：
 *   `AGENT_TIMEOUT_MS = clamp(3000 − ASR_p95 − 400, 800, 4000)`
 * ⚠️ 当前 **9750 未测**（缺 Bearer + 本机 6000 gateway 未起），故仍是初值 2500，不是量测结论。
 */
export const AGENT_TIMEOUT_MS = 2500;

/** 结果级降级原因：`timeout` / `error`；`null` = 未降级（含「坏 JSON 照发」这一有意选择） */
export type AgentDegraded = 'timeout' | 'error' | null;

/**
 * 只读旁路的降级位（`none` = 本次没用降级位；供 `logTiming` 打 `fallback=`）
 *
 * `skip` = 本次因**在途互斥**被直接挡回（没发 SSE、没等超时、也没报错）⇒ 走 R2 但降级原因不是
 * timeout/error。必须与 `timeout` 分开：混用会把真机诊断引向「模型 2.5s 都出不来」，
 * 直接喂错 06 §5.5 的判档证据（盲测 BL-C6）。
 */
export type AgentFallback = 'timeout' | 'error' | 'skip' | 'none';

export interface AgentJsonResult {
  /** 尽力 parse 出的对象；`null` 有两种含义：① parse 失败但原文可用；② final 无可 parse 内容（此时整体返回 null） */
  payload: Record<string, any> | null;
  /** agent final **原文**（可能带 ```json 围栏）—— 发给后端的就是它 */
  rawFinal: string;
  /** `dropped_count`（agent 原生给；R1b 才消费到 S5 尾条） */
  droppedCount: number;
  elapsedMs: number;
  degraded: AgentDegraded;
}

export interface AgentTiming {
  elapsedMs: number;
  degraded: AgentFallback;
}

/** 模块级只读旁路（照 `services/asr.ts:96 getLastAsrFailure()` 同款做法，不改 `NormalizeResult` 形状） */
let lastTiming: AgentTiming = { elapsedMs: 0, degraded: 'none' };

/** 读上一次 agent 段的耗时与降级位（只读，返回副本，调用方改不动内部状态） */
export function getLastAgentTiming(): AgentTiming {
  return { elapsedMs: lastTiming.elapsedMs, degraded: lastTiming.degraded };
}

/** 在途互斥旗（§4.4）：同一时刻只允许一条 agent SSE */
let agentInFlight = false;

/**
 * 登录墙文案（`agent-stream.ts:427-430` → `new Error('请先登录')`；401 也归此类）。
 *
 * ⚠️ 06 §4.3 #3 要求「错误文案**精确匹配**」，故 `401` **不做裸子串匹配**（P1 修复，盲测 BL-D4/BL-D5）：
 *   裸 `/401/i` 会把 `请求失败 (HTTP 500) traceId=1728454012345`（traceId 含 401）、
 *   `amount_cents 401 字段类型错误` 全判成登录墙 ⇒ 抛 4010、**放弃 R2 降级**，
 *   本可出卡的一句话变成「登录已过期」+「这句没记上」（同时违反 V18「其它 onError → 降级」）。
 *
 * 收紧形态的选择与理由：
 *   ① **不选** `\b401\b`：`amount_cents 401 字段类型错误` 里 `401` 左右都是空格，`\b401\b` 照样命中 ⇒ 修不掉 BL-D5；
 *      而 `\b` 在 `1728454012345` 内部不成立、只挡住 BL-D4，挡不住 BL-D5 ⇒ 换不来正确性。
 *   ② **选**「括号包裹的 HTTP 状态码」`(HTTP 401)`：真 401 文案在本仓库**只有一个产出点**
 *      ——`agent-stream.ts:481` 的 `` `请求失败 (HTTP ${res.statusCode})` `` 模板（`res.statusCode===401`），
 *      形态固定为括号包住 `HTTP <code>`；而 traceId / 字段名 / 金额里的 `401` 从不出现在这种括号形态中。
 *   ③ 全角括号一并容忍（`（HTTP 401）`）：服务端 `res.data.message` 可能用中文标点，属同一语义；
 *      不硬编码 `请求失败` 前缀，避免 `agent-stream.ts` 改文案时静默把登录墙判丢。
 */
const LOGIN_ERR_RE = /请先登录|登录已过期|未登录|unauthorized|[(（]\s*HTTP\s*401\s*[)）]/i;

/** 尽力 parse：取首个 `{` 到末个 `}`（围栏/前后缀都容忍） */
function tryParsePayload(trimmed: string): { ok: boolean; value: Record<string, any> | null } {
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, value: null };
  try {
    const value = JSON.parse(trimmed.slice(start, end + 1));
    if (value && typeof value === 'object') return { ok: true, value: value as Record<string, any> };
    return { ok: false, value: null };
  } catch {
    return { ok: false, value: null };
  }
}

/** 形状预检（§4.3 #7）：`entries` 必须是非空数组，否则降级 R2（绝不给后端一个空 entries 撞 entries_empty） */
function hasUsableEntries(payload: Record<string, any> | null): boolean {
  if (!payload) return false;
  const entries = (payload as any).entries;
  return Array.isArray(entries) && entries.length > 0;
}

/**
 * 读 `dropped_count`（缺失/非数 → 0；本卡只出参，R1b 才上屏）。
 *
 * 类型收口（P2 修复，盲测 BL-E8）：`Number(true) === 1` 会把布尔 `dropped_count:true` 算成
 * 「还有 1 笔没记」→ R1b 虚报。故只接受两种形态：
 *   ① `typeof === 'number'`（有限数）；
 *   ② **十进制数字串** `^\d+(\.\d+)?$`（`BL-E7` 已把 `'2'→2` 钉成既有契约，收口时不能把它改红）。
 * 布尔 / `null` / 对象 / 其它串 / `NaN` / `Infinity` 一律 0。
 *
 * ⚠️ 字符串分支必须用**白名单正则**而不是 `Number(s)`：`Number()` 会认 `'0x10'→16`、`'0b11'→3`、
 * `'1e3'→1000`（hex/bin/科学计数），那就不是「纯数字」了（复核 rd-tester-2 指出，已修）。
 */
function readDroppedCount(payload: Record<string, any> | null): number {
  if (!payload) return 0;
  const raw = (payload as any).dropped_count;
  let n: number;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) n = Number(raw.trim());
  else return 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 取 agent 的 final 原文（主路径），失败/超时返回 `null`（调用方降级到 R2）。
 *
 * @param rawText 用户原话（手输或 ASR 文本）
 * @param opts.timeoutMs 覆盖超时（单测用；生产不传 = `AGENT_TIMEOUT_MS`）
 */
export function fetchAgentJson(
  rawText: string,
  opts: { timeoutMs?: number; source?: 'chat' | 'tool' } = {},
): Promise<AgentJsonResult | null> {
  const text = String(rawText == null ? '' : rawText);
  if (!text.trim()) {
    // 空白输入：本次 agent 根本没跑。必须**主动置零**，否则会沿用上一次的 `timeout`（如 `elapsedMs=2500`），
    // `logTiming` 就把「这句没发请求」误报成「agent 超时」（原「遗留 2」，复核 rd-tester-2 实测后修掉）。
    // 取 `none` 而不是 `skip`：`skip` 专指「因在途互斥被挡回」（发了不说话 ≠ 被互斥挡回）；
    // 且 `none` 与「从未跑过」同值，符合 BL-C5 的既有口径（该例断言此处即 `none`，未改断言）。
    lastTiming = { elapsedMs: 0, degraded: 'none' };
    return Promise.resolve(null);
  }

  // 在途互斥：已在途 → 本次直接返回 null（走 R2），**不发第二条 SSE**（§4.4）
  // ⚠️ 旁路位必须改写成 `skip`（P2 修复，盲测 BL-C6）：若不写，`lastTiming` 会沿用上一次的
  //    `timeout`，`logTiming` 的 `fallback=` 就把「因在途而放弃」误报成「本轮超时」，
  //    直接污染 06 §5.5 的判档证据。`elapsedMs=0` 是实情（本次没等就返回），靠 `fallback=skip` 区分。
  if (agentInFlight) {
    lastTiming = { elapsedMs: 0, degraded: 'skip' };
    return Promise.resolve(null);
  }
  agentInFlight = true;

  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : AGENT_TIMEOUT_MS;
  const startedAt = Date.now();

  return new Promise<AgentJsonResult | null>((resolve, reject) => {
    /** 单次 resolve 旗（§4.2 硬约束 ①）：late final / 二次 onError 一律被丢弃 */
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    /** 唯一出口：置 settled、清 timer、复位互斥、记旁路、resolve */
    const settle = (
      value: { payload: Record<string, any> | null; rawFinal: string; droppedCount: number } | null,
      degraded: AgentDegraded,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      agentInFlight = false;
      const elapsedMs = Date.now() - startedAt;
      lastTiming = { elapsedMs, degraded: degraded === null ? 'none' : degraded };
      resolve(value ? { ...value, elapsedMs, degraded } : null);
    };

    /** 登录墙：不降级，抛 4010（§4.3 #3 → 页面 `index.ts:379-381` 现有文案） */
    const settleLogin = (message: string): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      agentInFlight = false;
      // 不降级 ⇒ 不算 fallback；仍记录耗时便于定位「登录失效也要等一轮」
      lastTiming = { elapsedMs: Date.now() - startedAt, degraded: 'none' };
      reject(new LedgerApiError(4010, message || '请先登录'));
    };

    timer = setTimeout(() => {
      // #1 / #9：超时或流中断（既无 final 也无 error）只能靠这里止损
      settle(null, 'timeout');
    }, timeoutMs);

    const onReply = (content: string): void => {
      const rawFinal = String(content == null ? '' : content);
      const trimmed = rawFinal.trim();
      // #4 空串 / #5 无 `{` → 降级 R2
      if (!trimmed || trimmed.indexOf('{') < 0) {
        settle(null, 'error');
        return;
      }
      const parsed = tryParsePayload(trimmed);
      if (!parsed.ok) {
        // #6 / #8：**不降级**，原文照发后端判（端侧不纠正字段类型，可观测性交给后端日志）
        settle({ payload: null, rawFinal, droppedCount: 0 }, null);
        return;
      }
      if (!hasUsableEntries(parsed.value)) {
        // #7：entries 非数组 / 空 → 降级 R2
        settle(null, 'error');
        return;
      }
      settle({ payload: parsed.value, rawFinal, droppedCount: readDroppedCount(parsed.value) }, null);
    };

    const onError = (err: Error): void => {
      const message = String((err && err.message) || '请求失败');
      if (LOGIN_ERR_RE.test(message)) {
        settleLogin(message);
        return;
      }
      // #2：网络 / HTTP ≥400 / SSE error 事件 → 静默降级（不 toast，记账主流程不被打断）
      settle(null, 'error');
    };

    try {
      // P3 已拍板 `source:'tool'`：工具页产生的会话不进「对话记录」列表（`agent-stream.ts:148-151`）
      createAgentApi('ledger').stream(text, { source: opts.source || 'tool' }, { onReply, onError });
    } catch {
      settle(null, 'error');
    }
  });
}
