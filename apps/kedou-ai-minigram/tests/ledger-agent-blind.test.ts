/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-agent-blind.test.ts
// 卡 R1a · 独立盲测（rd-tester，2026-12-09）
//
// 与 `tests/ledger-agent.test.ts`（开发自测）的区别：
//   ① 不看实现思路，只按 `06-A1b实施方案` §4.3 兜底矩阵 9 行 / §4.9 判据 R1-J2…J12 / §4.5 不变量写期望；
//   ② 用例按**攻击面**组织（超时边界 / late final / 互斥泄漏 / 登录墙文案族 / final 形态 / 页面 token / 契约透传），
//      不复跑开发写过的 13 例；
//   ③ 刻意断言**6 个开发没测的打点**（含 3 个已判红的缺陷锚点，见各 it 的 `🔴 盲测红例` 注释）。
//
// 唯一被 mock 的接缝是 `createAgentApi`（不发真网）；`services/ledger` 与 `services/ledger-agent` 都是真身——
// 切换点与旁路是本次被验对象，换成桩会让用例退化成「测自己的 mock」。
//
// ⚠️ 页面目录有 776B 模板 `index.js` 占位，jest 默认 js 优先 ⇒ require 必须写全 `.ts`。
//
// ═══════════════════════════════════════════════════════════════════════════
// 🔴 双口径（2026-12-09 17:xx 重签，原 `20-R1a修复后复核` 的放行条件 ①）
//
// 本文件两个数字属于**两个不同的前提**，不许混着引用：
//
//   口径①「发布态」= `AGENT_ENABLED=false`（**当前发布值**，R1 退出主路径）：
//       `loadFresh()` **默认**走这条（不打开开关）⇒ BL-A…BL-H 的 44 条既有用例 + 末组 4 条发布态契约。
//       跑法：`npx jest tests/ledger-agent-blind.test.ts`（默认即是）。
//
//   口径②「开关打开」= `__setAgentEnabledForTest(true)`（R1 若复活才会是这形态）：
//       仅 3 条 —— `BL-F1 / BL-F2 / BL-G5`，收在 `describe('R1 接线（开关打开）')` 里，
//       每条用完不泄漏（`loadFresh` 每次 isolateModules 重建模块，开关不跨用例）。
//
// 历史（照实留痕，不粉饰）：
//   2026-12-09 16:35 我（上一轮盲测）落本文件时是 47 条、`loadFresh()` **不带**开关覆盖，
//   当时跑的 4 条红是 `BL-C6 / BL-D4 / BL-D5 / BL-E8`；16:47 开发为适配「形态 1」把开关
//   直接写进 `loadFresh()` 主体（未在自述中披露，见 `20-R1a修复后复核` §2），使全文件都变成口径②，
//   于是「盲测 47/47」实际是「开关打开后 47/47」，而**发布态原件是 44/47**（红：F1/F2/G5）。
//   本次重签把它改成：默认口径①、口径② 只圈 3 条，并把发布态契约补成独占一组。
// ═══════════════════════════════════════════════════════════════════════════

jest.mock('../services/agent-stream', () => ({
  createAgentApi: (agentId: string) => ({
    agentId,
    stream: (userInput: string, options: any, handlers: any) => {
      const call = { agentId, input: userInput, options, handlers };
      blindCalls.push(call);
      blindImpl(call);
    },
  }),
}));

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => 'tk',
  isLoggedOut: () => false,
  // D2：与真实模块导出面保持一致（详见 ledger-agent.test.ts 同处注释）
  ERR_NOT_LOGGED_IN: 'NOT_LOGGED_IN',
}));

/** asr 只给形状（页面层用例用），不要真录音器 */
let blindAsrPhase = 'idle';
jest.mock('../services/asr', () => ({
  startAsr: jest.fn(),
  releaseAsr: jest.fn(async () => null),
  cancelAsr: jest.fn(() => { blindAsrPhase = 'idle'; }),
  onAsrState: jest.fn(() => () => {}),
  getAsrState: jest.fn(() => ({ phase: blindAsrPhase, seconds: 0, autoStopped: false })),
  getLastAsrFailure: jest.fn(() => null),
  onAsrAutoResult: jest.fn(() => () => {}),
}));

interface BlindCall {
  agentId: string;
  input: string;
  options: any;
  handlers: { onReply?: (c: string) => void; onError: (e: Error) => void };
}

let blindCalls: BlindCall[] = [];
/** 默认「流中断」：handler 永不回调，只能靠自设计时器收尾 */
let blindImpl: (call: BlindCall) => void = () => {};

const VALID_2 = JSON.stringify({
  intent: 'multi',
  entries: [
    { direction: 'expense', amount_cents: 1800, category_code: 'transport', date_raw: '今天', time_raw: '' },
    { direction: 'expense', amount_cents: 1500, category_code: 'food', date_raw: '', time_raw: '' },
  ],
});

/**
 * 每次拿干净模块（`ledger-agent` 有 `agentInFlight` / `lastTiming` 会话级状态）。
 *
 * **口径**：默认 = **发布态**（`AGENT_ENABLED=false`，不碰覆盖位）。只有明确需要「R1 若复活」
 * 形态的用例才传 `{ agentEnabled: true }` —— 目前只有 3 条：`BL-F1 / BL-F2 / BL-G5`（见文件头双口径）。
 * 传 `false`/不传时把覆盖位复位成 `null`（= 读 `AGENT_ENABLED`），避免上一条用例的 `true` 泄漏。
 */
function loadFresh(opts: { agentEnabled?: boolean } = {}): { agent: any; ledger: any; req: any } {
  let agent: any; let ledger: any; let req: any;
  jest.isolateModules(() => {
    agent = require('../services/ledger-agent');
    ledger = require('../services/ledger');
    req = require('../utils/request');
    ledger.__setAgentEnabledForTest(opts.agentEnabled === true ? true : null);
  });
  return { agent, ledger, req };
}

/** 不 await 也能观测「是否已 settle」（fake timers 下必须） */
function track(p: Promise<any>): { done: boolean; value: any; err: any } {
  const st: { done: boolean; value: any; err: any } = { done: false, value: null, err: null };
  p.then((v) => { st.done = true; st.value = v; }, (e) => { st.done = true; st.err = e; });
  return st;
}
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };

beforeEach(() => {
  blindCalls = [];
  blindImpl = () => { /* 流中断 */ };
  blindAsrPhase = 'idle';
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-A · 超时边界与计时器（06 §4.3 #1/#9、§4.2 硬约束①）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-A · 超时边界与计时器', () => {
  it('BL-A1 timeoutMs=2500 → 2499 未结算 / 2500 结算为 null + degraded=timeout', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五', { timeoutMs: 2500 });
      const st = track(p);
      jest.advanceTimersByTime(2499);
      await flush();
      expect(st.done).toBe(false); // 边界左：差 1ms 不许提前降级
      jest.advanceTimersByTime(1);
      await flush();
      expect(st.done).toBe(true);
      expect(st.value).toBeNull();
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');
    } finally { jest.useRealTimers(); }
  });

  it('BL-A2 timeoutMs=2499 → 2498 未结算 / 2499 结算（阈值读 opts，不写死常量）', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五', { timeoutMs: 2499 });
      const st = track(p);
      jest.advanceTimersByTime(2498);
      await flush();
      expect(st.done).toBe(false);
      jest.advanceTimersByTime(1);
      await flush();
      expect(st.done).toBe(true);
      expect(st.value).toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it('BL-A3 timeoutMs=2501 → 2500 未结算 / 2501 结算', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五', { timeoutMs: 2501 });
      const st = track(p);
      jest.advanceTimersByTime(2500);
      await flush();
      expect(st.done).toBe(false);
      jest.advanceTimersByTime(1);
      await flush();
      expect(st.done).toBe(true);
    } finally { jest.useRealTimers(); }
  });

  it('BL-A4 超时收尾后定时器已清（getTimerCount===0，不泄漏 open handle）', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五');
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p;
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  it('BL-A5 登录墙 reject 路径也要清定时器（否则每次登录失效留一个 2.5s 定时器）', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      blindImpl = (c) => c.handlers.onError(new Error('请先登录'));
      const p = agent.fetchAgentJson('午饭三十五');
      track(p);
      await flush();
      expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  it('BL-A6 超时后互斥旗已释放 → 下一句真的重新发起 stream 且能拿到结果', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p1 = agent.fetchAgentJson('第一句');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p1;
      expect(blindCalls).toHaveLength(1);

      blindImpl = (c) => c.handlers.onReply!(VALID_2);
      const r2 = await agent.fetchAgentJson('第二句');
      expect(blindCalls).toHaveLength(2); // 真的发了第二条，不是被上次的在途旗挡住
      expect(r2).not.toBeNull();
      expect(r2.rawFinal).toBe(VALID_2);
    } finally { jest.useRealTimers(); }
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-B · late final（06 §4.7 风险 3 / §4.9 R1-J4）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-B · late final 不二次 resolve', () => {
  it('BL-B1 超时后再来合法 final（1 次）→ 结果仍 null、lastTiming 不被改写', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五');
      track(p);
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await flush();
      const before = { ...agent.getLastAgentTiming() };
      expect(before.degraded).toBe('timeout');

      blindCalls[0].handlers.onReply!(VALID_2);
      await flush();
      expect(agent.getLastAgentTiming()).toEqual(before); // 被 settled 旗挡掉
    } finally { jest.useRealTimers(); }
  });

  it('BL-B2 超时后再来合法 final（连来 2 次）→ lastTiming 仍是被超时写的那份', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五');
      const st = track(p);
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await flush();
      blindCalls[0].handlers.onReply!(VALID_2);
      blindCalls[0].handlers.onReply!(VALID_2);
      await flush();
      expect(st.value).toBeNull();
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');
      // 而且没把互斥旗卡住（下一次仍能真发）
      blindImpl = (c) => c.handlers.onReply!(VALID_2);
      const r = await agent.fetchAgentJson('下一句');
      expect(r).not.toBeNull();
    } finally { jest.useRealTimers(); }
  });

  it('BL-B3 旧请求的 late final 不许污染新请求的结果（跨请求隔离）', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p1 = agent.fetchAgentJson('旧句');
      track(p1);
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await flush();

      const OLD = JSON.stringify({ intent: 'record', entries: [{ direction: 'expense', amount_cents: 111 }] });
      const NEW = JSON.stringify({ intent: 'record', entries: [{ direction: 'expense', amount_cents: 222 }] });
      const p2 = agent.fetchAgentJson('新句');
      const st2 = track(p2);
      // 旧流的 final 在新请求在途时到达
      blindCalls[0].handlers.onReply!(OLD);
      await flush();
      blindCalls[1].handlers.onReply!(NEW);
      await flush();
      expect(st2.value).not.toBeNull();
      expect(st2.value.rawFinal).toBe(NEW);
      expect(st2.value.payload.entries[0].amount_cents).toBe(222);
    } finally { jest.useRealTimers(); }
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-C · 在途互斥与「旗是否泄漏」（06 §4.4 / §4.9 R1-J7）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-C · 在途互斥与旗泄漏', () => {
  it('BL-C1 并发 2 次 → 只发 1 条 stream，第 2 次立即 null（不等超时）', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p1 = agent.fetchAgentJson('第一句');
      const st2 = track(agent.fetchAgentJson('第二句'));
      await flush();
      expect(blindCalls).toHaveLength(1);
      expect(st2.done).toBe(true); // 立即返回，不是挂到超时才返回
      expect(st2.value).toBeNull();
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p1;
    } finally { jest.useRealTimers(); }
  });

  it('BL-C2 并发 3 次（间隔 1ms）→ 仍只发 1 条 stream', async () => {
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      const p1 = agent.fetchAgentJson('a');
      jest.advanceTimersByTime(1);
      const p2 = agent.fetchAgentJson('b');
      jest.advanceTimersByTime(1);
      const p3 = agent.fetchAgentJson('c');
      expect(blindCalls).toHaveLength(1);
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      const rs = await Promise.all([p1, p2, p3]);
      expect(rs.every((r) => r === null)).toBe(true);
      // 全部收尾后旗必须已复位
      blindImpl = (c) => c.handlers.onReply!(VALID_2);
      expect(await agent.fetchAgentJson('d')).not.toBeNull();
      expect(blindCalls).toHaveLength(2);
    } finally { jest.useRealTimers(); }
  });

  it('BL-C3 登录墙 reject 路径不泄漏在途旗（抛完之后还能正常发一条）', async () => {
    const { agent } = loadFresh();
    blindImpl = (c) => c.handlers.onError(new Error('请先登录'));
    await agent.fetchAgentJson('x').catch(() => null);
    blindImpl = (c) => c.handlers.onReply!(VALID_2);
    const r = await agent.fetchAgentJson('y');
    expect(blindCalls).toHaveLength(2);
    expect(r).not.toBeNull();
  });

  it('BL-C4 createAgentApi().stream() 同步 throw 路径不泄漏在途旗', async () => {
    const { agent } = loadFresh();
    blindImpl = () => { throw new Error('stream boom'); };
    const r = await agent.fetchAgentJson('x');
    expect(r).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
    blindImpl = (c) => c.handlers.onReply!(VALID_2);
    expect(await agent.fetchAgentJson('y')).not.toBeNull();
    expect(blindCalls).toHaveLength(2);
  });

  it('BL-C5 rawText 空白提前 return：不发 stream、不占旗、不污染 lastTiming', async () => {
    const { agent } = loadFresh();
    expect(await agent.fetchAgentJson('   ')).toBeNull();
    expect(blindCalls).toHaveLength(0);
    expect(agent.getLastAgentTiming().degraded).toBe('none'); // 没跑过 agent ⇒ 不是降级
    blindImpl = (c) => c.handlers.onReply!(VALID_2);
    expect(await agent.fetchAgentJson('午饭三十五')).not.toBeNull();
  });

  it('🔴 盲测红例 BL-C6 互斥跳过时 fallback 位被标成上一次的 timeout（本次并没有超时）', async () => {
    // 判据口径：`fallback=` 的语义是「本次用了哪个降级位」（06 §4.1 第 5 项 / §4.3 #1）。
    // 互斥跳过本次是「因在途而放弃 agent」，不是超时；标成 timeout 会把真机诊断引向
    // 「模型 2.5s 都出不来」⇒ 直接喂错 06 §5.5 的判档证据。
    const { agent } = loadFresh();
    jest.useFakeTimers();
    try {
      // 先造一次真超时，让 lastTiming 落在 timeout
      const p1 = agent.fetchAgentJson('第一句');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p1;
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');

      // 在途时第二句被互斥挡住
      const p2 = agent.fetchAgentJson('第二句');
      const r3 = await agent.fetchAgentJson('第三句');
      expect(r3).toBeNull();
      // 期望：本次没超时，不该继续报 timeout
      expect(agent.getLastAgentTiming().degraded).not.toBe('timeout');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p2;
    } finally { jest.useRealTimers(); }
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-D · 登录墙文案族（06 §4.3 #3「错误文案精确匹配」/ §4.9 R1-J5 / V18）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-D · 登录墙文案族与误判', () => {
  const LOGIN_MSGS = ['请先登录', '登录已过期', '未登录', '请求失败 (HTTP 401)', 'unauthorized', 'Unauthorized'];

  it('BL-D1 六种登录墙文案 → 一律 4010 且不降级（fallback 不算降级）', async () => {
    const { agent, ledger } = loadFresh();
    for (const m of LOGIN_MSGS) {
      blindImpl = (c) => c.handlers.onError(new Error(m));
      let err: any = null;
      await agent.fetchAgentJson('午饭三十七').catch((e: any) => { err = e; });
      expect(err).not.toBeNull();
      expect(err).toBeInstanceOf(ledger.LedgerApiError);
      expect(err.code).toBe(4010);
      expect(agent.getLastAgentTiming().degraded).toBe('none');
    }
  });

  it('BL-D2 普通 500 → 降级 null + error，不抛', async () => {
    const { agent } = loadFresh();
    blindImpl = (c) => c.handlers.onError(new Error('请求失败 (HTTP 500)'));
    const r = await agent.fetchAgentJson('午饭三十五');
    expect(r).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('BL-D3 onError(new Error(\'\')) / onError(无 message 对象) → 降级且不抛', async () => {
    const { agent } = loadFresh();
    blindImpl = (c) => c.handlers.onError(new Error(''));
    expect(await agent.fetchAgentJson('午饭')).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');

    blindImpl = (c) => c.handlers.onError({} as any);
    expect(await agent.fetchAgentJson('午饭')).toBeNull();
  });

  it('🔴 盲测红例 BL-D4 非登录的 500，其文案带 traceId（含 401 子串）被误判成登录墙', async () => {
    // 06 §4.3 #3 判定点写的是「错误文案**精确匹配**」；且 V18 写「其它 onError → 降级」。
    // agent-stream.ts:483 的文案取自服务端 `res.data.message`（任意文本），
    // traceId / 毫秒时间戳里出现 "401" 是正常现象 ⇒ 宽正则 `/401/i` 会把 500 判成登录墙。
    // 后果：① 文案错成「登录已过期，请重新登录」；② 放弃 R2 降级 ⇒ 本可出卡的一句变成「这句没记上」。
    const { agent } = loadFresh();
    blindImpl = (c) => c.handlers.onError(new Error('请求失败 (HTTP 500) traceId=1728454012345'));
    let err: any = null;
    const r = await agent.fetchAgentJson('午饭三十五').catch((e: any) => { err = e; return 'rejected'; });
    expect(err).toBeNull();      // 期望：这不是登录墙
    expect(r).toBeNull();        // 期望：降级 R2
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('🔴 盲测红例 BL-D5 字段校验文案里出现 "401" 也被误判成登录墙', async () => {
    const { agent } = loadFresh();
    blindImpl = (c) => c.handlers.onError(new Error('amount_cents 401 字段类型错误'));
    let err: any = null;
    await agent.fetchAgentJson('午饭三十五').catch((e: any) => { err = e; });
    expect(err).toBeNull(); // 期望：降级而不是 4010
  });

  it('BL-D6 现状记录：真 401 但服务端文案不含登录词 → 走降级（文案降级为通用错误，见产物 P2）', async () => {
    // 与 BL-D4/D5 是同一个根因的**反面**：词表（请先登录/登录已过期/未登录/unauthorized/401）漏了
    // 服务端常见的中文 401 文案（如「token 无效」「登录状态失效」）。
    // 不判红（06 §4.3 #3 只点名 `请先登录`），只把现状钉住，防将来改正则时静默回退。
    const { agent } = loadFresh();
    blindImpl = (c) => c.handlers.onError(new Error('token 无效'));
    expect(await agent.fetchAgentJson('午饭三十五')).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-E · final 形态矩阵（06 §4.3 兜底矩阵 #4–#8）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-E · final 形态矩阵', () => {
  const run = async (agent: any, content: string) => {
    blindImpl = (c) => c.handlers.onReply!(content);
    return agent.fetchAgentJson('午饭三十五');
  };

  it('BL-E1 ```json 围栏 → rawFinal 逐字含围栏（端侧不剥）+ payload 可读', async () => {
    const { agent } = loadFresh();
    const fenced = '```json\n' + VALID_2 + '\n```';
    const r = await run(agent, fenced);
    expect(r).not.toBeNull();
    expect(r.rawFinal).toBe(fenced);
    expect(r.rawFinal.indexOf('```json')).toBe(0);
    expect(r.payload).not.toBeNull();
    expect(r.degraded).toBeNull();
  });

  it('BL-E2 JSON 前后夹中文说明 → 仍能 parse 出 payload，且原文照发', async () => {
    const { agent } = loadFresh();
    const content = `好的，我理解为这样：\n${VALID_2}\n需要我直接记上吗？`;
    const r = await run(agent, content);
    expect(r).not.toBeNull();
    expect(r.payload).not.toBeNull();
    expect(r.rawFinal).toBe(content);
  });

  it('BL-E3 坏 JSON `{oops` → 返回非 null 且 payload=null（原文照发，交后端判）', async () => {
    const { agent } = loadFresh();
    const r = await run(agent, '{oops');
    expect(r).not.toBeNull();          // 「parse 失败 ≠ 丢句子」
    expect(r.payload).toBeNull();
    expect(r.rawFinal).toBe('{oops');
    expect(r.degraded).toBeNull();     // 不走降级位
  });

  it('BL-E4 `{}` / entries:[] / entries 非数组 → 三条都降级 null + error', async () => {
    const { agent } = loadFresh();
    expect(await run(agent, '{}')).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');

    expect(await run(agent, JSON.stringify({ intent: 'clarify', entries: [], question: '多少钱？' }))).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');

    expect(await run(agent, JSON.stringify({ intent: 'record', entries: { a: 1 } }))).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('BL-E5 final 空串 / 纯中文（无 `{`）→ 降级 null + error', async () => {
    const { agent } = loadFresh();
    expect(await run(agent, '   ')).toBeNull();
    expect(await run(agent, '我没听懂这句话')).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('BL-E6 两个 JSON 拼接 `{...}{...}` → parse 失败 ⇒ 原文照发（非 null / payload null）', async () => {
    const { agent } = loadFresh();
    const content = `{"intent":"record","entries":[{"direction":"expense","amount_cents":1}]}{"x":2}`;
    const r = await run(agent, content);
    expect(r).not.toBeNull();
    expect(r.payload).toBeNull();
    expect(r.rawFinal).toBe(content);
  });

  it('BL-E7 dropped_count 数字族：\'2\'→2 / -1→0 / 2.7→2 / 缺失→0', async () => {
    const { agent } = loadFresh();
    const one = [{ direction: 'expense', amount_cents: 100 }];
    const mk = (dc: any) => JSON.stringify({ intent: 'multi', entries: one, dropped_count: dc });

    expect((await run(agent, mk('2'))).droppedCount).toBe(2);
    expect((await run(agent, mk(-1))).droppedCount).toBe(0);
    expect((await run(agent, mk(2.7))).droppedCount).toBe(2);
    expect((await run(agent, JSON.stringify({ intent: 'multi', entries: one }))).droppedCount).toBe(0);
  });

  it('🔴 盲测红例 BL-E8 dropped_count 为布尔 true → 被算成 1 笔（R1b 会虚报「还有 1 笔没记」）', async () => {
    const { agent } = loadFresh();
    const content = JSON.stringify({ intent: 'multi', entries: [{ direction: 'expense', amount_cents: 100 }], dropped_count: true });
    const r = await run(agent, content);
    expect(r).not.toBeNull();
    // 期望：`dropped_count` 不是数字就不算（0）。实际：Number(true)===1 ⇒ 1。
    expect(r.droppedCount).toBe(0);
  });

  it('BL-E9 字段类型错（amount_cents 为字符串）→ 端侧不纠正，rawFinal 原样送出', async () => {
    const { agent } = loadFresh();
    const content = JSON.stringify({ intent: 'record', entries: [{ direction: 'expense', amount_cents: '3500' }] });
    const r = await run(agent, content);
    expect(r).not.toBeNull();
    expect(r.rawFinal).toBe(content);
    expect(r.payload.entries[0].amount_cents).toBe('3500'); // 仍是字符串，端侧没转成数字
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-F · 契约面：normalizeText 透传与入参（06 §3.1 第3项 / §4.5③ / V16）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-F · 契约面（发布态：降级回落 R2 / 入参形状未变）', () => {
  // ⚠️ 归属说明（重签）：原 `BL-F1`（4010 透传）与 `BL-F2`（agentJson === rawFinal 原文）**已移出本组**，
  //    移入文件末尾 `describe('R1 接线（开关打开）')` —— 它们的前提是「agent 真被调用」，发布态下
  //    `AGENT_ENABLED=false` 根本不会调 agent，留在本组会让本组的数字归属含混。断言一字未改。

  it('BL-F3 降级时 agentJson 回落 R2（且金额非 0 非 null），rawText 不变', async () => {
    const { ledger, req } = loadFresh();
    req.post.mockResolvedValue({ code: 0, data: { draft: { intent: 'record', entries: [] }, warnings: [] } });
    blindImpl = (c) => c.handlers.onError(new Error('请求失败 (HTTP 503)'));
    const raw = '午饭三十五';
    await ledger.normalizeText({ rawText: raw, clientTs: Date.now(), tzOffsetMin: 480 });
    const body = req.post.mock.calls[0][1];
    expect(body.agentJson).toBe(JSON.stringify(ledger.textToAgentJson(raw)));
    expect(JSON.parse(body.agentJson).entries[0].amount_cents).toBe(3500);
  });

  it('BL-F4 clientTs 校验仍在最前（10 位秒值 → 抛，且不白等 agent）', async () => {
    const { ledger } = loadFresh();
    let err: any = null;
    await ledger.normalizeText({ rawText: '午饭', clientTs: 1736400000, tzOffsetMin: 480 }).catch((e: any) => { err = e; });
    expect(err).not.toBeNull();
    expect(String(err.message)).toMatch(/clientTs/);
    expect(blindCalls).toHaveLength(0); // 校验先于 agent，不该先发一条 SSE
  });

  it('BL-F5 normalizeText 入参只 3 个键（rawText/clientTs/tzOffsetMin），出参形状未被 R1a 改动', async () => {
    const { ledger, req } = loadFresh();
    const draft = { intent: 'record', entries: [{ direction: 'expense', amountCents: 3500 }], question: '' };
    req.post.mockResolvedValue({ code: 0, data: { draft, warnings: ['x'] } });
    blindImpl = (c) => c.handlers.onReply!(VALID_2);
    const out = await ledger.normalizeText({ rawText: '午饭三十五', clientTs: Date.now(), tzOffsetMin: 480 });
    expect(out).toEqual({ draft, warnings: ['x'] });
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-G · 页面层（06 §4.5③ / §4.9 R1-J8 / §4.1 第5项）
// ═══════════════════════════════════════════════════════════════
describe('组 BL-G · 页面层（teardownAsr / logTiming）', () => {
  let capturedPage: any = null;

  const makePage = (): any => {
    const p: any = { ...capturedPage };
    p.data = JSON.parse(JSON.stringify(capturedPage.data));
    p.setData = (patch: any) => Object.assign(p.data, patch);
    return p;
  };

  beforeEach(() => {
    jest.resetModules();
    capturedPage = null;
    blindCalls = [];
    blindImpl = () => {};
    blindAsrPhase = 'idle';
    (global as any).Page = (cfg: any) => { capturedPage = cfg; };
    require('../packageLedger/pages/ledger/index/index.ts');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete (global as any).Page;
  });

  it('BL-G1 teardownAsr 在 phase!==idle：token+1、cancelAsr 被调、浮层收起', () => {
    const asrMock = require('../services/asr');
    blindAsrPhase = 's2';
    const page = makePage();
    const before = page._runToken;
    page.teardownAsr();
    expect(page._runToken).toBe(before + 1);
    expect(asrMock.cancelAsr).toHaveBeenCalledTimes(1);
    expect(page.data.panel).toBe('none');
  });

  it('BL-G2 teardownAsr 在 phase===idle：token 照样 +1，但不动 sound（不调 cancelAsr）', () => {
    const asrMock = require('../services/asr');
    blindAsrPhase = 'idle';
    const page = makePage();
    const before = page._runToken;
    page.teardownAsr();
    expect(page._runToken).toBe(before + 1);
    expect(asrMock.cancelAsr).toHaveBeenCalledTimes(0);
  });

  it('BL-G3 onHide 后在途 normalize 回来不 setsData drawerOpen；对照组（不 teardown）必须开抽屉', async () => {
    const ledger = require('../services/ledger');
    const result = {
      draft: { intent: 'record', entries: [{ direction: 'expense', amountCents: 3500, categoryCode: 'food', occurredAtMs: Date.now() }] },
      warnings: [],
    };

    // 实验组：teardown（模拟 onHide）
    const page = makePage();
    let resolveA: any = null;
    jest.spyOn(ledger, 'normalizeText').mockImplementation(() => new Promise((res) => { resolveA = res; }));
    const pending = page.recognizeText('午饭三十五');
    page.teardownAsr();
    resolveA(result);
    await pending;
    expect(page.data.drawerOpen).toBe(false); // 隐藏页不许被拉起抽屉

    // 对照组：不 teardown，同一条路必须开抽屉（否则上面那条就是假绿）
    const page2 = makePage();
    let resolveB: any = null;
    jest.spyOn(ledger, 'normalizeText').mockImplementation(() => new Promise((res) => { resolveB = res; }));
    const pending2 = page2.recognizeText('午饭三十五');
    resolveB(result);
    await pending2;
    expect(page2.data.drawerOpen).toBe(true);
  });

  it('BL-G4 logTiming 缺 _tVoice（手输路径）→ 静默返回，不抛、不打印、不写 data.timing', () => {
    const page = makePage();
    page._tVoice = 0;
    page._tText = Date.now();
    const logs: string[] = [];
    const real = console.log;
    console.log = (...a: any[]) => { logs.push(a.join(' ')); };
    let threw: any = null;
    try { page.logTiming(); } catch (e: any) { threw = e; }
    console.log = real;
    expect(threw).toBeNull();
    expect(logs).toHaveLength(0);
    // data.timing 默认是空串（页面 data 初始值），这里要求「保持原样、没被本次改写」
    expect(page.data.timing).toBe('');
  });

  // ⚠️ 归属说明（重签）：原 `BL-G5`（logTiming 的 `agent <n>ms · fallback=…` 四段）**已移出本组**，
  //    移入文件末尾 `describe('R1 接线（开关打开）')` —— 它验的是「开关打开时的分段时间文案」，
  //    发布态下页面打的是 `agent disabled`（本组 BL-G4 与末组「发布态契约」已覆盖）。断言一字未改。

  it('BL-G6 4010 → 页面给「登录已过期…」文案；非 4010 → 通用「这句没记上」', async () => {
    const ledger = require('../services/ledger');
    const pageA = makePage();
    jest.spyOn(ledger, 'normalizeText').mockRejectedValue(Object.assign(new Error('请先登录'), { code: 4010 }));
    await pageA.recognizeText('午饭三十五');
    expect(pageA.data.tip).toMatch(/登录已过期/);
    expect(pageA.data.drawerOpen).toBe(false);

    const pageB = makePage();
    jest.spyOn(ledger, 'normalizeText').mockRejectedValue(new Error('boom'));
    await pageB.recognizeText('午饭三十五');
    expect(pageB.data.tip).toMatch(/这句没记上/);
  });

  it('BL-G7 全 null 笔被 filter 掉 → 不出空卡，tip 明说「没识别出可记的账」', async () => {
    const ledger = require('../services/ledger');
    const page = makePage();
    jest.spyOn(ledger, 'normalizeText').mockResolvedValue({
      draft: { intent: 'clarify', entries: [{ direction: 'expense', amountCents: null }] },
      warnings: ['amount_missing'],
    });
    await page.recognizeText('记一笔');
    expect(page.data.drawerOpen).toBe(false);
    expect(page.data.tip).toMatch(/没识别出可记的账/);
  });
});

// ═══════════════════════════════════════════════════════════════
// 组 BL-H · 日期族×字盲测（自选 5 组，开发 A7 未覆盖）
// 口径：06 §3.4-B「排除集优先」⇒ 表外/上上周族一律 date_raw=''；表内可解词整串照抄
// ═══════════════════════════════════════════════════════════════
describe('组 BL-H · 日期族×字（我方自选，不与开发 A7 12 例重复）', () => {
  it('BL-H1 上上上个星期三（三个「上」）→ date_raw=\'\'（不许截成「上个星期三」）', () => {
    const { ledger } = loadFresh();
    const j: any = ledger.textToAgentJson('上上上个星期三菜30');
    expect(j.entries[0].date_raw).toBe('');
    expect(j.entries[0].amount_cents).toBe(3000);
  });

  it('BL-H2 上一个礼拜天（表外：上个+礼拜族）→ date_raw=\'\'（不许截成「礼拜天」）', () => {
    const { ledger } = loadFresh();
    const j: any = ledger.textToAgentJson('上一个礼拜天打车18');
    expect(j.entries[0].date_raw).toBe('');
    expect(j.entries[0].amount_cents).toBe(1800);
  });

  it('BL-H3 上上个周（无「字」）→ date_raw=\'\'，且不把「周」当金额', () => {
    const { ledger } = loadFresh();
    const j: any = ledger.textToAgentJson('上上个周买菜20');
    expect(j.entries[0].date_raw).toBe('');
    expect(j.entries[0].amount_cents).toBe(2000);
  });

  it('BL-H4 上上上礼拜一（三「上」+礼拜）→ date_raw=\'\'，金额不被「一」污染', () => {
    const { ledger } = loadFresh();
    const j: any = ledger.textToAgentJson('上上上礼拜一房租3000');
    expect(j.entries[0].date_raw).toBe('');
    expect(j.entries[0].amount_cents).toBe(300000);
  });

  it('BL-H5 上个星期三（表内可解词）→ 整串照抄，不被当排除集', () => {
    const { ledger } = loadFresh();
    const j: any = ledger.textToAgentJson('上个星期三午饭35');
    expect(j.entries[0].date_raw).toBe('上个星期三');
    expect(j.entries[0].amount_cents).toBe(3500);
  });
});

// ═══════════════════════════════════════════════════════════════
// 口径② · 「R1 接线（开关打开）」= 3 条（原 BL-F1 / BL-F2 / BL-G5）
//   前提：`__setAgentEnabledForTest(true)`。断言与 2026-12-09 16:35 原件**逐字一致**，只挪了位置
//   （重签原因见文件头「双口径」）。这 3 条**不属于发布态数字**，引用时必须写明前提。
// ═══════════════════════════════════════════════════════════════
describe('R1 接线（开关打开）· AGENT_ENABLED override = true', () => {
  // 页面层用例（BL-G5）需要页面实例；harness 与组 BL-G 同源（resetModules + 捕获 Page 配置）
  let capturedPage: any = null;

  const makePage = (): any => {
    const p: any = { ...capturedPage };
    p.data = JSON.parse(JSON.stringify(capturedPage.data));
    p.setData = (patch: any) => Object.assign(p.data, patch);
    return p;
  };

  beforeEach(() => {
    jest.resetModules();
    capturedPage = null;
    blindCalls = [];
    blindImpl = () => {};
    blindAsrPhase = 'idle';
    (global as any).Page = (cfg: any) => { capturedPage = cfg; };
    require('../packageLedger/pages/ledger/index/index.ts');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete (global as any).Page;
  });

  it('BL-F1 4010 从 fetchAgentJson 透传到 normalizeText 的调用方，不被吞成降级', async () => {
    const { ledger, req } = loadFresh({ agentEnabled: true }); // 口径②
    blindImpl = (c) => c.handlers.onError(new Error('请先登录'));
    let err: any = null;
    await ledger.normalizeText({ rawText: '午饭三十五', clientTs: Date.now(), tzOffsetMin: 480 }).catch((e: any) => { err = e; });
    expect(err).not.toBeNull();
    expect(err.code).toBe(4010);
    expect(req.post).toHaveBeenCalledTimes(0); // 没把请求发出去
  });

  it('BL-F2 agent 成功时 agentJson 是 rawFinal 原文（围栏在），不是 JSON.stringify(payload)', async () => {
    const { ledger, req } = loadFresh({ agentEnabled: true }); // 口径②
    req.post.mockResolvedValue({ code: 0, data: { draft: { intent: 'multi', entries: [] }, warnings: [] } });
    const fenced = '```json\n' + VALID_2 + '\n```';
    blindImpl = (c) => c.handlers.onReply!(fenced);
    await ledger.normalizeText({ rawText: '打车18，奶茶15', clientTs: Date.now(), tzOffsetMin: 480 });
    const body = req.post.mock.calls[0][1];
    expect(body.agentJson).toBe(fenced);
    expect(body.agentJson).not.toBe(JSON.stringify(JSON.parse(VALID_2)));
    expect(body.rawText).toBe('打车18，奶茶15'); // rawText 与 clientTs 口径未变
    expect(body.tzOffsetMin).toBe(480);
  });

  it('BL-G5 logTiming 有完整时间戳 → 一行里同时含 voice→text / normalize / agent / fallback 四段', () => {
    // 口径②：开关打开才有 `agent <n>ms · fallback=` 段；发布态只打 `agent disabled`（见末组）
    require('../services/ledger').__setAgentEnabledForTest(true);
    const page = makePage();
    page._tVoice = Date.now() - 1500;
    page._tText = Date.now() - 400;
    const logs: string[] = [];
    const real = console.log;
    console.log = (...a: any[]) => { logs.push(a.join(' ')); };
    page.logTiming();
    console.log = real;
    const line = logs.join('|');
    expect(line).toMatch(/\[ledger\]\[timing\]/);
    expect(line).toMatch(/voice→text \d+ms/);
    expect(line).toMatch(/normalize \d+ms/);
    expect(line).toMatch(/agent \d+ms/);
    expect(line).toMatch(/fallback=(timeout|error|skip|none)/); // 补 skip（P2 新增取值）
    expect(page.data.timing).toBe(line.replace('[ledger][timing] ', ''));
  });
});

// ═══════════════════════════════════════════════════════════════
// 口径① · 「发布态（AGENT_ENABLED=false）」契约 = 4 条（2026-12-09 重签新增）
//   发布态是**当前线上值**，这 4 条是它的独占契约：agent 不被调用 / 走 R2 / 打 agent disabled /
//   stale 旁路位不许漏进文案。原盲测（47 条）里没有这组，故「发布态」此前只有开发自测覆盖。
// ═══════════════════════════════════════════════════════════════
describe('发布态（AGENT_ENABLED=false）· 发布态契约', () => {
  let capturedPage: any = null;

  const makePage = (): any => {
    const p: any = { ...capturedPage };
    p.data = JSON.parse(JSON.stringify(capturedPage.data));
    p.setData = (patch: any) => Object.assign(p.data, patch);
    return p;
  };

  beforeEach(() => {
    jest.resetModules();
    capturedPage = null;
    blindCalls = [];
    blindImpl = () => {};
    blindAsrPhase = 'idle';
    (global as any).Page = (cfg: any) => { capturedPage = cfg; };
    require('../packageLedger/pages/ledger/index/index.ts');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete (global as any).Page;
  });

  it('PUB-1 出厂值：AGENT_ENABLED === false，且 isAgentEnabled() 读它（覆盖位为 null）', () => {
    const { ledger } = loadFresh(); // 默认口径①
    expect(ledger.AGENT_ENABLED).toBe(false);
    expect(ledger.isAgentEnabled()).toBe(false);
  });

  it('PUB-2 发布态 normalizeText 不发 agent 流：stream 零调用，agentJson 回落 R2（且 R2 真解析出金额）', async () => {
    const { ledger, req } = loadFresh();
    req.post.mockResolvedValue({ code: 0, data: { draft: { intent: 'record', entries: [] }, warnings: [] } });
    // 故意让流「能成功」：若开关失效真走了 agent，agentJson 会变成 VALID_2 ⇒ 断言必红
    blindImpl = (c) => c.handlers.onReply!(VALID_2);

    const raw = '午饭三十五';
    await ledger.normalizeText({ rawText: raw, clientTs: Date.now(), tzOffsetMin: 480 });

    expect(blindCalls).toHaveLength(0); // agent 一次没发
    const body = req.post.mock.calls[0][1];
    expect(body.agentJson).toBe(JSON.stringify(ledger.textToAgentJson(raw)));
    expect(JSON.parse(body.agentJson).entries[0].amount_cents).toBe(3500); // 不是「没调 agent 也没解析」
  });

  it('PUB-3 发布态 logTiming 打 `agent disabled`，且不含 `fallback=` / `agent <n>ms`', () => {
    const page = makePage();
    page._tVoice = Date.now() - 1500;
    page._tText = Date.now() - 400;
    const logs: string[] = [];
    const real = console.log;
    console.log = (...a: any[]) => { logs.push(a.join(' ')); };
    page.logTiming();
    console.log = real;

    const line = logs.join('|');
    expect(line).toMatch(/agent disabled/);
    expect(line).not.toMatch(/agent \d+ms/); // 不许被读成「agent 成功且很快」
    expect(line).not.toMatch(/fallback=/);   // `none` 与「未启用」不能混
    expect(line).toMatch(/voice→text \d+ms/);
    expect(line).toMatch(/normalize \d+ms/);
  });

  it('PUB-4 发布态下即使旁路位被上一次 timeout 污染，文案仍只打 agent disabled（不泄 fallback=）', async () => {
    const agent = require('../services/ledger-agent');
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('第一句'); // 发布态下页面不会调它，这里手工造 stale 位
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p;
    } finally {
      jest.useRealTimers();
    }
    expect(agent.getLastAgentTiming().degraded).toBe('timeout'); // stale 位确实在

    const page = makePage();
    page._tVoice = Date.now() - 1500;
    page._tText = Date.now() - 400;
    const logs: string[] = [];
    const real = console.log;
    console.log = (...a: any[]) => { logs.push(a.join(' ')); };
    page.logTiming();
    console.log = real;

    const line = logs.join('|');
    expect(line).toMatch(/agent disabled/);
    expect(line).not.toMatch(/fallback=/); // stale timeout 不许漏进发布态文案
  });
});
