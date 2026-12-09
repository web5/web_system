/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-agent-verify.test.ts
// 复核专用（rd-tester 第二轮，2026-12-09）。**只加文件、不改别人的资产**。
//
// 目的（对应 20-复核 产物第 3/4/5 项）：
//   ① P1 新正则 `LOGIN_ERR_RE` 的反例矩阵（期望 vs 实际，逐条落表）
//   ② `dropped_count` 类型收口的边界反例（开发只钉了 number / 纯数字串）
//   ③ `skip` 新取值的旁路一致性 + 开发自述「遗留 2：空白输入不清旁路位」是否真实存在
//
// 隔离纪律：只 mock `createAgentApi` 一个接缝（与其他套一致），不 mock 被验模块。
//
// ⚠️ `export {}` 的作用（2026-12-09 17:14，team-lead 卡点 + rd-engineer-5/6 一手复现）：
//   本仓库的 `tests/*.test.ts` 都**没有 import/export** ⇒ TS 当它们是 **script（全局作用域）**，
//   跨文件同名顶层声明会撞 TS2451/TS2393（我 17:03 建的这份文件曾让 `npm run typecheck` exit 2，
//   与 `tests/ledger-agent.test.ts:54-55` 的 `mockStreamCalls/mockStreamImpl`、
//   `tests/ledger-agent-blind.test.ts` 的 `loadFresh` 撞名）。加这一行把本文件收进 **module scope**，
//   全局污染归零（我这边的标识符也已加 `vf*` 前缀，双保险）。**断言与用例数零改动**。
export {};

jest.mock('../services/agent-stream', () => ({
  createAgentApi: (agentId: string) => ({
    agentId,
    stream: (userInput: string, options: any, handlers: any) => {
      vfStreamCalls.push({ agentId, input: userInput, options, handlers });
      vfStreamImpl({ agentId, input: userInput, options, handlers });
    },
  }),
}));

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => 'tk',
  isLoggedOut: () => false,
}));

jest.mock('../services/asr', () => ({
  startAsr: jest.fn(),
  releaseAsr: jest.fn(async () => null),
  cancelAsr: jest.fn(),
  onAsrState: jest.fn(() => () => {}),
  getAsrState: jest.fn(() => ({ phase: 'idle', seconds: 0, autoStopped: false })),
  getLastAsrFailure: jest.fn(() => null),
  onAsrAutoResult: jest.fn(() => () => {}),
}));

interface VfCall {
  agentId: string;
  input: string;
  options: any;
  handlers: { onReply?: (c: string) => void; onError: (e: Error) => void };
}

let vfStreamCalls: VfCall[] = [];
let vfStreamImpl: (call: VfCall) => void = () => {};

function loadVerifyModules(): { agent: any; ledger: any; req: any } {
  let agent: any; let ledger: any; let req: any;
  jest.isolateModules(() => {
    agent = require('../services/ledger-agent');
    ledger = require('../services/ledger');
    req = require('../utils/request');
    ledger.__setAgentEnabledForTest(true);
  });
  return { agent, ledger, req };
}

beforeEach(() => {
  vfStreamCalls = [];
  vfStreamImpl = () => {};
});

/**
 * 把一条 `onError` 文案跑过真实现，返回归类结果。
 * `'4010'` = 判成登录墙（抛 LedgerApiError 4010）；`'degrade:error'` = 降级；其它原样返回。
 */
async function classifyErrMsg(msg: string): Promise<string> {
  const { agent } = loadVerifyModules();
  vfStreamImpl = (c) => c.handlers.onError(new Error(msg));
  let err: any = null;
  const r = await agent.fetchAgentJson('午饭三十五').catch((e: any) => { err = e; return 'rejected'; });
  if (err) return `4010(${err.code})`;
  const t = agent.getLastAgentTiming();
  return r === null ? `degrade:${t.degraded}` : `passthrough:${String(r.rawFinal).slice(0, 12)}`;
}

// ═══════════════════════════════════════════════════════════════
// V-P1 · 新正则反例矩阵
// ═══════════════════════════════════════════════════════════════
describe('V-P1 · 登录墙正则边界（现实现 vs 我按判据的期望）', () => {
  it('V-P1.1 不许修坏：括号形态 5 种真 401 都必须仍是 4010', async () => {
    const mustBeLogin = [
      '请求失败 (HTTP 401)',
      '请求失败（HTTP 401）',
      '请求失败 (HTTP  401 )',
      '请求失败 （HTTP　401）', // 全角空格 U+3000
      '请求失败 （ HTTP 401 )', // 中西混排括号
    ];
    const actual: Record<string, string> = {};
    for (const m of mustBeLogin) actual[m] = await classifyErrMsg(m);
    // 实际归类已逐条归档（20-R1a修复后复核-rd-tester.md §4 矩阵）：测试内不留 console.log（R1 红线门禁）
    for (const m of mustBeLogin) expect(actual[m]).toBe('4010(4010)');
  });

  it('V-P1.2 不许误判：V18「其它 onError → 降级」的 4 个反例', async () => {
    const mustDegrade = [
      '请求失败 (HTTP 500) traceId=1728454012345', // BL-D4 原例
      'amount_cents 401 字段类型错误',              // BL-D5 原例
      '请求失败 (HTTP 4010)',                       // 4010 不是 401
      'HTTP 500 (401 retries)',                     // 括号里是 500
    ];
    const actual: Record<string, string> = {};
    for (const m of mustDegrade) actual[m] = await classifyErrMsg(m);
    // 实际归类已逐条归档（20-R1a修复后复核-rd-tester.md §4 矩阵）：测试内不留 console.log（R1 红线门禁）
    for (const m of mustDegrade) expect(actual[m]).toBe('degrade:error');
  });

  it('V-P1.3 记录（不判红）：真 401 的 4 种非括号形态 —— 现实现会降级', async () => {
    const risky = [
      'http 401',
      'HTTP 401',
      '401',
      '401 Unauthorized',
      'token 无效 (HTTP 401)',
    ];
    const actual: Record<string, string> = {};
    for (const m of risky) actual[m] = await classifyErrMsg(m);
    // 只断言「有记录」，具体值进产物表格（是否为缺陷取决于服务端会不会产出这种文案）。
    // 该表已落在 20-R1a修复后复核-rd-tester.md §4：测试内不留 console.log（R1 红线门禁）
    expect(Object.keys(actual)).toHaveLength(risky.length);
  });
  it('V-P1.4 兜底：agent 文案没认出来（降级）后，normalize POST 的 code 4010 仍能把登录墙判出来', async () => {
    // 场景：真 401 但文案是「令牌无效或已过期」(auth.guard.ts:55) / 「Authorization header missing」(auth.guard.ts:46)
    // 服务端 filter 固定回 HTTP 200 + code 4010 ⇒ agent 层认不出来会降级，但 normalize 那一次 post 仍带 4010。
    const { ledger, req } = loadVerifyModules();
    req.post.mockResolvedValue({ code: 4010, message: '令牌无效或已过期', data: null });
    vfStreamImpl = (c) => c.handlers.onError(new Error('令牌无效或已过期'));
    let err: any = null;
    await ledger.normalizeText({ rawText: '午饭三十五', clientTs: Date.now(), tzOffsetMin: 480 })
      .catch((e: any) => { err = e; });
    expect(err).not.toBeNull();
    expect(err.code).toBe(4010); // 页面 index.ts:390 据此给「登录已过期」
    expect(req.post).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════
// V-DC · dropped_count 类型收口边界
// ═══════════════════════════════════════════════════════════════
describe('V-DC · dropped_count 收口边界（含开发没钉的形态）', () => {
  const one = [{ direction: 'expense', amount_cents: 100 }];
  const mk = (dc: any) => JSON.stringify({ intent: 'multi', entries: one, dropped_count: dc });

  async function runWith(dc: any): Promise<number> {
    const { agent } = loadVerifyModules();
    vfStreamImpl = (c) => c.handlers.onReply!(mk(dc));
    const r = await agent.fetchAgentJson('午饭三十五');
    return r.droppedCount;
  }

  it('V-DC.1 已钉契约（不许回归）：2 / "2" / 2.7 / -1 / 缺失', async () => {
    const actual: Record<string, number> = {
      '2': await runWith(2),
      "'2'": await runWith('2'),
      '2.7': await runWith(2.7),
      '-1': await runWith(-1),
      'missing': await runWith(undefined),
    };
    // 实际值已归档（20-R1a修复后复核 §4 矩阵）：测试内不留 console.log（R1 红线门禁）
    expect(actual['2']).toBe(2);
    expect(actual["'2'"]).toBe(2);
    expect(actual['2.7']).toBe(2);
    expect(actual['-1']).toBe(0);
    expect(actual['missing']).toBe(0);
  });

  it('V-DC.2 P2 目的：布尔 / 非数字串 / null / 对象 / 数组 / Infinity / NaN → 0', async () => {
    const actual: Record<string, number> = {
      true: await runWith(true),
      false: await runWith(false),
      null: await runWith(null),
      "'abc'": await runWith('abc'),
      "''": await runWith(''),
      "'   '": await runWith('   '),
      '{}': await runWith({}),
      '[]': await runWith([]),
      'Infinity': await runWith(Infinity),
      'NaN': await runWith(NaN),
      "'Infinity'": await runWith('Infinity'),
    };
    // 实际值已归档（20-R1a修复后复核 §4 矩阵）：测试内不留 console.log（R1 红线门禁）
    for (const k of Object.keys(actual)) expect(actual[k]).toBe(0);
  });

  it('V-DC.3 修后契约（2026-12-09 重签）：非十进制数值串一律 0（实现改用 ^\\d+(\\.\\d+)?$ 白名单）', async () => {
    // 重签说明（别当成放宽）：本用例 17:03 版只「记录」实际值（当时实测 `'0x10'→16`、`'0b11'→3`、
    // `'1e3'→1000`，是**未修现状**）。实现已按复核建议改成白名单（`services/ledger-agent.ts:137`），
    // 故此处改钉**修后契约**：非十进制数值串必须 0；两端空白容忍、小数取整仍按 BL-E7。
    const actual: Record<string, number> = {
      "'0x10'": await runWith('0x10'),
      "'0b11'": await runWith('0b11'),
      "'0o17'": await runWith('0o17'),
      "'1e3'": await runWith('1e3'),
      "'+2'": await runWith('+2'),
      "'2px'": await runWith('2px'),
      "' 2 '": await runWith(' 2 '),
      "'2.7'": await runWith('2.7'),
    };
    // 实际值已归档（20-R1a修复后复核 §4 矩阵）：测试内不留 console.log（R1 红线门禁）
    for (const k of ["'0x10'", "'0b11'", "'0o17'", "'1e3'", "'+2'", "'2px'"]) {
      expect(actual[k]).toBe(0); // 白名单外一律 0（旧实现在这里是 16 / 3 / 15 / 1000 / 2 / 0）
    }
    expect(actual["' 2 '"]).toBe(2); // 两端空白容忍（BL-E7 的 '2'→2 衍生）
    expect(actual["'2.7'"]).toBe(2); // 小数取整，不回归
  });
});

// ═══════════════════════════════════════════════════════════════
// V-SKIP · skip 旁路一致性 + 「空白输入不清旁路位」是否真存在
// ═══════════════════════════════════════════════════════════════
describe('V-SKIP · 互斥跳过与旁路位', () => {
  it('V-SKIP.1 跳过 → skip；跳过之后再成功一次 → 必须回到 none（不残留 skip）', async () => {
    const { agent } = loadVerifyModules();
    jest.useFakeTimers();
    try {
      const p1 = agent.fetchAgentJson('第一句');
      const r2 = await agent.fetchAgentJson('第二句'); // 被互斥挡回
      expect(r2).toBeNull();
      expect(agent.getLastAgentTiming()).toEqual({ elapsedMs: 0, degraded: 'skip' });

      vfStreamImpl = (c) => c.handlers.onReply!(
        JSON.stringify({ intent: 'record', entries: [{ direction: 'expense', amount_cents: 3500 }] }),
      );
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p1;
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');

      const ok = await agent.fetchAgentJson('第三句');
      expect(ok).not.toBeNull();
      expect(agent.getLastAgentTiming().degraded).toBe('none');
    } finally { jest.useRealTimers(); }
  });

  it('V-SKIP.2 修后契约（2026-12-09 重签）：超时后接一次空白输入 → 旁路位必须置 none，不许残留 timeout', async () => {
    // 重签说明（别当成放宽）：本用例 17:03 版断言的是「仍是 timeout」= **修前现状**（当时登记的
    // 「遗留 2」）。实现已于 `services/ledger-agent.ts:153-160` 改为「空白输入 = agent 未被调用 ⇒
    // { elapsedMs:0, degraded:'none' }」，并注明「取 none 而非 skip：与从未跑过同值，符合 BL-C5 口径」。
    // 故此处改钉**修后契约**：空白输入必须把上一次的 timeout 清掉，且 elapsedMs 归零。
    // 判据来源没变（06 §4.1 第 5 项：`fallback=` 是「本次」的降级位），变的是被测实现。
    const { agent } = loadVerifyModules();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('第一句');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p;
      expect(agent.getLastAgentTiming().degraded).toBe('timeout'); // 先确认 stale 位真的落上了

      const callsBefore = vfStreamCalls.length;
      expect(await agent.fetchAgentJson('   ')).toBeNull(); // PRD：空白不发流
      expect(vfStreamCalls.length).toBe(callsBefore);     // 确认真的没发
      // 空白输入后的 lastTiming 由下一行断言钉住：测试内不留 console.log（R1 红线门禁）
      expect(agent.getLastAgentTiming()).toEqual({ elapsedMs: 0, degraded: 'none' }); // 修后契约
    } finally { jest.useRealTimers(); }
  });
});
