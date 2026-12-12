/// <reference types="node" />
/// <reference types="jest" />
// tests/ledger-agent.test.ts
// 卡 R1a · 接流 + 兜底 + 超时 + 互斥 TDD（逐例对齐 `06-A1b实施方案` §4.8 的 #1–#9、#11–#13）
//
// 为什么这么测：`fetchAgentJson` 面对的是「返回 void、不可 abort」的 SSE（§4.2），
// 失败面全在时序上（超时 / late final / 并发），只能靠 mock `createAgentApi` 把时序捏在手里。
// 断言一律到「行为」—— 降级位是 null、原文逐字、只发一条 stream、token 失效后不回写。
//
// 刻意**不** mock `services/ledger` 与 `services/ledger-agent`：
//   #12 要验的就是「切换点」本身（agent 为 null 时 agentJson 必须等于 R2 的输出），
//   把被验的两个模块换成桩会让用例退化成「测自己的 mock」。
//   唯一被 mock 的接缝是 `createAgentApi`（不发真网）。
//
// #10（`dropped_count`）归卡 R1b，本文件不写。

jest.mock('../services/agent-stream', () => ({
  createAgentApi: (agentId: string) => ({
    agentId,
    stream: (userInput: string, options: any, handlers: any) => {
      const call = { agentId, input: userInput, options, handlers };
      mockStreamCalls.push(call);
      mockStreamImpl(call);
    },
  }),
}));

jest.mock('../utils/request', () => ({
  get: jest.fn(),
  post: jest.fn(),
  request: jest.fn(),
  getToken: () => 'tk',
  isLoggedOut: () => false,
  // D2：页面 failTip / recognizeText 用该常量区分「本地未登录」与「服务端错误」。
  // mock 必须与真实模块的导出面保持一致，否则页面里拿到 undefined，会让「无 code 的通用错误」
  // 被误判成「未登录」（BL-G6「非 4010 → 通用文案」会假失败）。
  ERR_NOT_LOGGED_IN: 'NOT_LOGGED_IN',
}));

// 页面在 #13 / J8 才用到 asr；只给形状，不要真录音器
jest.mock('../services/asr', () => ({
  startAsr: jest.fn(),
  releaseAsr: jest.fn(async () => null),
  cancelAsr: jest.fn(),
  onAsrState: jest.fn(() => () => {}),
  getAsrState: jest.fn(() => ({ phase: 'idle', seconds: 0, autoStopped: false })),
  getLastAsrFailure: jest.fn(() => null),
  onAsrAutoResult: jest.fn(() => () => {}),
}));

interface StreamCall {
  agentId: string;
  input: string;
  options: any;
  handlers: { onReply?: (c: string) => void; onError: (e: Error) => void };
}

let mockStreamCalls: StreamCall[] = [];
let mockStreamImpl: (call: StreamCall) => void = () => {
  /* 默认永不复用：模拟「流中断，既无 final 也无 error」，只能靠超时收尾 */
};

/**
 * 每次用干净模块：`ledger-agent` 内部有 `agentInFlight` / `lastTiming` 会话级状态。
 * `utils/request` 必须**在同一 isolateModules 注册表里**取 —— 否则拿到的是外层注册表的
 * 另一个 mock 实例，`post.mock.calls` 永远是空的（本次踩过）。
 */
function loadAgentAndLedger(): { agent: any; ledger: any; req: any } {
  let agent: any;
  let ledger: any;
  let req: any;
  jest.isolateModules(() => {
    agent = require('../services/ledger-agent');
    ledger = require('../services/ledger');
    req = require('../utils/request');
  });
  return { agent, ledger, req };
}

const VALID_FINAL = JSON.stringify({
  intent: 'record',
  entries: [
    { direction: 'expense', amount_cents: 3500, category_code: 'food', date_raw: '今天', time_raw: '' },
    { direction: 'expense', amount_cents: 1800, category_code: 'transport', date_raw: '昨天', time_raw: '' },
  ],
  dropped_count: 0,
});

beforeEach(() => {
  mockStreamCalls.length = 0;
  mockStreamImpl = () => {
    /* 默认永不复用 */
  };
  /**
   * 清 mock 调用历史（P1/P2 补测时补的隔离卫生，**不改断言**）。
   *
   * 为什么必需：组 C / 组 F2 的页面用例会 `jest.resetModules()`，之后 `jest.isolateModules` 拿到的
   * `utils/request` mock 可能变成**跨用例共享的同一个 jest.fn**（实测 D2 的 `post.mock.calls[0]`
   * 读到的是 D1 留下的那次调用 ⇒ `agentJson` 变成 R2 输出、用例假红）。清历史后每条用例只看自己的调用。
   */
  jest.clearAllMocks();
});

describe('组 A · fetchAgentJson（§4.8 #1–#9、#11）', () => {
  it('#1 正常 final（合法 JSON 带 2 笔）→ rawFinal 逐字返回，且 normalizeText 的 agentJson === rawFinal', async () => {
    const { agent, ledger, req } = loadAgentAndLedger();
    // 形态 1（`16` §8）：`AGENT_ENABLED` 发布态为 false（R1 退出主路径）。本例要验的是
    // 「agent 成功时切换点把 rawFinal 照发」，故显式打开开关；默认关闭态见组 D（D1/D3）。
    ledger.__setAgentEnabledForTest(true);
    req.post.mockResolvedValue({
      code: 0,
      data: { draft: { intent: 'record', entries: [] }, warnings: [] },
    });
    mockStreamImpl = (call) => call.handlers.onReply!(VALID_FINAL);

    const r = await agent.fetchAgentJson('午饭三十五，昨天打车十八块');
    expect(r).not.toBeNull();
    expect(r.rawFinal).toBe(VALID_FINAL);
    expect(r.payload).not.toBeNull();
    expect(Array.isArray(r.payload.entries)).toBe(true);
    expect(r.degraded).toBeNull();
    // P3 已拍板：工具页 source='tool'（不进「对话记录」列表）
    expect(mockStreamCalls[0].options).toEqual({ source: 'tool' });
    expect(mockStreamCalls[0].agentId).toBe('ledger');

    await ledger.normalizeText({ rawText: '午饭三十五，昨天打车十八块', clientTs: Date.now(), tzOffsetMin: 480 });
    expect(req.post).toHaveBeenCalledTimes(1);
    expect(req.post.mock.calls[0][1].agentJson).toBe(VALID_FINAL);
  });

  it('#2 final 带 ```json 围栏 → rawFinal 逐字包含围栏（端侧不剥，交后端）', async () => {
    const { agent } = loadAgentAndLedger();
    const fenced = '```json\n' + VALID_FINAL + '\n```';
    mockStreamImpl = (call) => call.handlers.onReply!(fenced);

    const r = await agent.fetchAgentJson('午饭三十五');
    expect(r).not.toBeNull();
    expect(r.rawFinal).toBe(fenced);
    expect(r.rawFinal).toContain('```json');
    // parse 只为读 dropped_count，围栏不影响「原文主形态」
    expect(r.payload).not.toBeNull();
  });

  it('#3 超时（handler 永不回调，fake timers 推 2500ms）→ null + degraded=timeout + 耗时≈AGENT_TIMEOUT_MS', async () => {
    const { agent } = loadAgentAndLedger();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五');
      expect(agent.getLastAgentTiming().degraded).toBe('none'); // 未收尾前还是上一次的位
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      const r = await p;
      expect(r).toBeNull();
      const t = agent.getLastAgentTiming();
      expect(t.degraded).toBe('timeout');
      expect(t.elapsedMs).toBeGreaterThanOrEqual(agent.AGENT_TIMEOUT_MS - 50);
    } finally {
      jest.useRealTimers();
    }
  });

  it('#4 超时后 late final 到达 → 不二次 resolve、不改写已返回结果（settled 旗）', async () => {
    const { agent } = loadAgentAndLedger();
    jest.useFakeTimers();
    try {
      const p = agent.fetchAgentJson('午饭三十五');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS + 100);
      const r1 = await p;
      expect(r1).toBeNull();
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');

      // late final：真实链路里底层 wx.request 仍在飞，final 会在超时后才到
      mockStreamCalls[0].handlers.onReply!(VALID_FINAL);
      const r2 = await p; // 同一个 promise
      expect(r2).toBeNull();
      // 降级位没被 late final 改写（若 settle 二次执行，这里会变成 'none'）
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');
    } finally {
      jest.useRealTimers();
    }
  });

  it('#5 onError(请先登录) → 抛 LedgerApiError 且 code===4010（不降级）', async () => {
    const { agent, ledger } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onError(new Error('请先登录'));

    await expect(agent.fetchAgentJson('午饭三十五')).rejects.toBeInstanceOf(ledger.LedgerApiError);
    // 再验一次 code（instanceof 之外，页面 catch 读的是 err.code）
    const p = agent.fetchAgentJson('午饭三十五');
    await expect(p).rejects.toMatchObject({ code: 4010, name: 'LedgerApiError' });
    // 不降级 ⇒ fallback 位不算降级
    expect(agent.getLastAgentTiming().degraded).toBe('none');
  });

  it('#6 onError(HTTP 500) → 降级 null + degraded=error（静默，不抛）', async () => {
    const { agent } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onError(new Error('请求失败 (HTTP 500)'));

    const r = await agent.fetchAgentJson('午饭三十五');
    expect(r).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('#7 final 空串 / final 无 { → 均降级 null', async () => {
    const { agent } = loadAgentAndLedger();

    mockStreamImpl = (call) => call.handlers.onReply!('   ');
    expect(await agent.fetchAgentJson('午饭三十五')).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');

    mockStreamImpl = (call) => call.handlers.onReply!('我没听懂这句话');
    expect(await agent.fetchAgentJson('午饭三十五')).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('#8 final 有 { 但非法 JSON（{oops）→ 返回原文、payload===null、degraded===null（后端判）', async () => {
    const { agent } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onReply!('{oops');

    const r = await agent.fetchAgentJson('午饭三十五');
    expect(r).not.toBeNull(); // 关键：不因 parse 失败丢掉这句话
    expect(r.rawFinal).toBe('{oops');
    expect(r.payload).toBeNull();
    expect(r.degraded).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('none');
  });

  it('#9 合法 JSON 但 entries:[] → 降级 null（不给后端空 entries 撞 entries_empty）', async () => {
    const { agent } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onReply!(JSON.stringify({ intent: 'clarify', entries: [], question: '记多少？' }));

    const r = await agent.fetchAgentJson('午饭');
    expect(r).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('#11 在途互斥 → 并发调两次只发起 1 次 stream，第 2 次直接 null', async () => {
    const { agent } = loadAgentAndLedger();
    const p1 = agent.fetchAgentJson('午饭三十五');
    const p2 = agent.fetchAgentJson('昨天打车十八块');

    expect(mockStreamCalls).toHaveLength(1); // 第 2 条 SSE 根本没发
    expect(await p2).toBeNull();

    mockStreamCalls[0].handlers.onReply!(VALID_FINAL);
    const r1 = await p1;
    expect(r1).not.toBeNull();
    expect(r1.rawFinal).toBe(VALID_FINAL);
  });
});

describe('组 B · 降级位切换点（§4.8 #12）', () => {
  it('#12 fetchAgentJson 走降级（agent 失败）→ normalizeText 的 agentJson === JSON.stringify(textToAgentJson(raw))', async () => {
    const { ledger, req } = loadAgentAndLedger();
    req.post.mockResolvedValue({ code: 0, data: { draft: { intent: 'record', entries: [] }, warnings: [] } });
    // agent 失败（HTTP 500）→ fetchAgentJson 返回 null
    mockStreamImpl = (call) => call.handlers.onError(new Error('请求失败 (HTTP 500)'));

    const raw = '午饭三十五';
    await ledger.normalizeText({ rawText: raw, clientTs: Date.now(), tzOffsetMin: 480 });

    const expected = JSON.stringify(ledger.textToAgentJson(raw));
    expect(req.post.mock.calls[0][1].agentJson).toBe(expected);
    // R2 生效的旁证：金额解析为 3500（不是 0、不是 null）
    const parsed = JSON.parse(req.post.mock.calls[0][1].agentJson);
    expect(parsed.entries[0].amount_cents).toBe(3500);
  });
});

describe('组 C · 页面接线（§4.8 #13 / R1-J8）', () => {
  let capturedPage: any = null;

  function makePage(): any {
    const page: any = { ...capturedPage };
    page.data = JSON.parse(JSON.stringify(capturedPage.data));
    page.setData = (patch: any) => Object.assign(page.data, patch);
    return page;
  }

  beforeEach(() => {
    jest.resetModules();
    mockStreamCalls.length = 0;
    mockStreamImpl = () => {
      /* 永不复用：靠超时收尾 */
    };
    capturedPage = null;
    (global as any).Page = (cfg: any) => {
      capturedPage = cfg;
    };
    // 页面自身 require 链会带上 ledger / ledger-agent（同一注册表）
    // ⚠️ 必须写全 `.ts`：每个页面目录里都有一个 776B 的模板 `index.js` 占位
    //   （`project.config.json` 的 `useCompilerPlugins:["typescript"]` 才是真身），
    //   jest 默认 `moduleFileExtensions` 里 js 在 ts 前面，不写扩展名会 require 到空模板。
    require('../packageLedger/pages/ledger/index/index.ts');
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete (global as any).Page;
  });

  it('#13 logTiming 出现 agent <n>ms 与 fallback=timeout|error|none', async () => {
    const page = makePage();
    // 形态 1：默认 false 下 logTiming 只打 `agent disabled`（由组 D 的 D3 覆盖）；
    // 本例验的是 agent 段的 ON 文案，故先把开关打开（同一次 require 注册表，页面读到的是同一实例）。
    require('../services/ledger').__setAgentEnabledForTest(true);
    const agent = require('../services/ledger-agent');
    jest.useFakeTimers();
    try {
      // ① 超时 → fallback=timeout
      const p = agent.fetchAgentJson('午饭三十五');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p;
    } finally {
      jest.useRealTimers();
    }
    page._tVoice = Date.now() - 2000;
    page._tText = Date.now() - 1000;
    page.logTiming();
    expect(page.data.timing).toMatch(/agent \d+ms/);
    expect(page.data.timing).toMatch(/fallback=timeout/);
    expect(page.data.timing).toMatch(/voice→text \d+ms/);
    expect(page.data.timing).toMatch(/normalize \d+ms/);

    // ② agent 成功 → fallback=none
    mockStreamImpl = (call) => call.handlers.onReply!(VALID_FINAL);
    const r = await agent.fetchAgentJson('午饭三十五');
    expect(r).not.toBeNull();
    page.logTiming();
    expect(page.data.timing).toMatch(/fallback=none/);

    // ③ agent 流报错 → fallback=error
    mockStreamImpl = (call) => call.handlers.onError(new Error('请求失败 (HTTP 500)'));
    await agent.fetchAgentJson('午饭三十五');
    page.logTiming();
    expect(page.data.timing).toMatch(/fallback=error/);
  });

  it('R1-J8 teardownAsr 递增 _runToken → onHide 后在途 normalize 回来不回写隐藏页', async () => {
    const page = makePage();
    const ledger = require('../services/ledger');
    let resolveNorm: any = null;
    jest.spyOn(ledger, 'normalizeText').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNorm = resolve;
        }),
    );

    const pending = page.recognizeText('午饭三十五');
    const tokenAtStart = page._runToken;
    // 模拟 onHide
    page.teardownAsr();
    expect(page._runToken).toBe(tokenAtStart + 1);

    resolveNorm({
      draft: {
        intent: 'record',
        entries: [{ direction: 'expense', amountCents: 3500, categoryCode: 'food', occurredAtMs: Date.now() }],
      },
      warnings: [],
    });
    await pending;

    // 关键：抽屉没在隐藏页被拉起
    expect(page.data.drawerOpen).toBe(false);

    // 对照组：不 teardown 时同一路一定会开抽屉（证明上面那条不是「本来就不开」）
    const page2 = makePage();
    let resolveNorm2: any = null;
    jest.spyOn(ledger, 'normalizeText').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNorm2 = resolve;
        }),
    );
    const pending2 = page2.recognizeText('午饭三十五');
    resolveNorm2({
      draft: {
        intent: 'record',
        entries: [{ direction: 'expense', amountCents: 3500, categoryCode: 'food', occurredAtMs: Date.now() }],
      },
      warnings: [],
    });
    await pending2;
    expect(page2.data.drawerOpen).toBe(true);
  });
});


describe('组 D · 形态 1：AGENT_ENABLED 默认 false（R1 退出主路径，`16` §8）', () => {
  it('D1 false 时 normalizeText 不发 agent 流（stream 零调用），agentJson === JSON.stringify(textToAgentJson(raw))', async () => {
    const { ledger, req } = loadAgentAndLedger();
    req.post.mockResolvedValue({ code: 0, data: { draft: { intent: 'record', entries: [] }, warnings: [] } });
    // 故意让流「能成功」：若开关失效、真的走了 agent 分支，下面 agentJson 就会变成 VALID_FINAL ⇒ 断言必红
    mockStreamImpl = (call) => call.handlers.onReply!(VALID_FINAL);

    const raw = '午饭三十五，昨天打车十八块';
    await ledger.normalizeText({ rawText: raw, clientTs: Date.now(), tzOffsetMin: 480 });

    expect(ledger.AGENT_ENABLED).toBe(false); // 发布态默认值
    expect(mockStreamCalls).toHaveLength(0); // createAgentApi().stream 零调用
    expect(req.post).toHaveBeenCalledTimes(1);
    expect(req.post.mock.calls[0][1].agentJson).toBe(JSON.stringify(ledger.textToAgentJson(raw)));
    // 旁证：R2 真的解析出两笔，不是「没调 agent 但也没解析」
    const parsed = JSON.parse(req.post.mock.calls[0][1].agentJson);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0].amount_cents).toBe(3500);
  });

  it('D2 同一句在开关打开时走 agent 分支（stream 恰 1 次，agentJson === rawFinal）', async () => {
    const { ledger, req } = loadAgentAndLedger();
    ledger.__setAgentEnabledForTest(true);
    req.post.mockResolvedValue({ code: 0, data: { draft: { intent: 'record', entries: [] }, warnings: [] } });
    mockStreamImpl = (call) => call.handlers.onReply!(VALID_FINAL);

    const raw = '午饭三十五，昨天打车十八块';
    await ledger.normalizeText({ rawText: raw, clientTs: Date.now(), tzOffsetMin: 480 });

    expect(mockStreamCalls).toHaveLength(1);
    expect(mockStreamCalls[0].input).toBe(raw);
    expect(req.post.mock.calls[0][1].agentJson).toBe(VALID_FINAL);
  });

  describe('D3 页面 logTiming（默认 false）', () => {
    let capturedPage: any = null;

    function makePage(): any {
      const page: any = { ...capturedPage };
      page.data = JSON.parse(JSON.stringify(capturedPage.data));
      page.setData = (patch: any) => Object.assign(page.data, patch);
      return page;
    }

    beforeEach(() => {
      jest.resetModules();
      capturedPage = null;
      (global as any).Page = (cfg: any) => {
        capturedPage = cfg;
      };
      require('../packageLedger/pages/ledger/index/index.ts');
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
      delete (global as any).Page;
    });

    it('未启用时打 `agent disabled`，且不含 `agent <n>ms` / 不含 `fallback=`', () => {
      const page = makePage();
      page._tVoice = Date.now() - 1500;
      page._tText = Date.now() - 400;
      page.logTiming();

      const line = String(page.data.timing);
      expect(line).toMatch(/agent disabled/);
      expect(line).not.toMatch(/agent \d+ms/); // 不许被误读成「agent 成功且很快」
      expect(line).not.toMatch(/agent 0ms/);
      expect(line).not.toMatch(/fallback=/); // `fallback=none` 与「未启用」不能混
      // 其余三段口径不变
      expect(line).toMatch(/voice→text \d+ms/);
      expect(line).toMatch(/normalize \d+ms/);
      expect(line).toMatch(/total \d+ms/);
    });

    it('开关打开后恢复 `agent <n>ms · fallback=…`（证明 D3 的 disabled 文案来自开关，不是永久写死）', () => {
      require('../services/ledger').__setAgentEnabledForTest(true);
      const page = makePage();
      page._tVoice = Date.now() - 1500;
      page._tText = Date.now() - 400;
      page.logTiming();

      const line = String(page.data.timing);
      expect(line).toMatch(/agent \d+ms/);
      expect(line).toMatch(/fallback=(timeout|error|none)/);
      expect(line).not.toMatch(/agent disabled/);
    });
  });
});

describe('组 E · 登录墙文案精确匹配（P1 修复锚点 · 06 §4.3 #3 / V18）', () => {
  // 位置说明：本组与组 F 按「P1/P2 修复批次」追加在组 C 之后，文件内顺序 A→B→C→E→F→D，
  // 与执行顺序无关（各例都自带 isolateModules / 独立 page 注册表，互不依赖）。
  // 根因：旧正则 `/请先登录|登录已过期|未登录|unauthorized|401/i` 用**裸子串**认 401，
  // 于是任何夹带 "401" 文本的普通报错都被判成登录墙 ⇒ 抛 4010 + 放弃 R2 降级。
  // 修法：401 只认「括号包裹的 HTTP 状态码」`(HTTP 401)`（真 401 的唯一产出点 `agent-stream.ts:481`）。

  it('E1 500 的 traceId 含 "401" 子串 → 不是登录墙：null + degraded=error（R2 降级不许被放弃）', async () => {
    const { agent } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onError(new Error('请求失败 (HTTP 500) traceId=1728454012345'));

    let err: any = null;
    const r = await agent.fetchAgentJson('午饭三十五').catch((e: any) => {
      err = e;
      return 'rejected';
    });
    expect(err).toBeNull(); // 没抛 4010
    expect(r).toBeNull(); // 降级 R2
    expect(agent.getLastAgentTiming().degraded).toBe('error'); // 且降级原因是 error 不是 timeout
  });

  it('E2 字段校验文案里的 "401" 也不许判登录墙 → null + degraded=error', async () => {
    const { agent } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onError(new Error('amount_cents 401 字段类型错误'));

    let err: any = null;
    const r = await agent.fetchAgentJson('午饭三十五').catch((e: any) => {
      err = e;
      return 'rejected';
    });
    expect(err).toBeNull();
    expect(r).toBeNull();
    expect(agent.getLastAgentTiming().degraded).toBe('error');
  });

  it('E3 正例 `请求失败 (HTTP 401)` → 仍抛 LedgerApiError 4010（登录墙不许被修坏）', async () => {
    const { agent, ledger } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onError(new Error('请求失败 (HTTP 401)'));

    await expect(agent.fetchAgentJson('午饭三十五')).rejects.toMatchObject({ code: 4010, name: 'LedgerApiError' });
    expect(agent.getLastAgentTiming().degraded).toBe('none'); // 登录墙不占降级位
    // 其余登录墙文案族照旧（`请先登录` 已在组 A #5 覆盖，这里补另外两支）
    for (const m of ['登录已过期', 'unauthorized', 'Unauthorized', '未登录']) {
      mockStreamImpl = (call) => call.handlers.onError(new Error(m));
      await expect(agent.fetchAgentJson('午饭三十五')).rejects.toBeInstanceOf(ledger.LedgerApiError);
    }
  });

  it('E4 全角括号 `（HTTP 401）` 同属登录墙（服务端中文标点）', async () => {
    const { agent } = loadAgentAndLedger();
    mockStreamImpl = (call) => call.handlers.onError(new Error('请求失败 （HTTP 401）'));
    await expect(agent.fetchAgentJson('午饭三十五')).rejects.toMatchObject({ code: 4010 });
  });
});

describe('组 F · P2 修复锚点（互斥跳过语义 / dropped_count 类型收口）', () => {
  it('F1 互斥跳过 → 旁路位为 skip，不再沿用上一次的 timeout', async () => {
    const { agent } = loadAgentAndLedger();
    jest.useFakeTimers();
    try {
      // 先造一次真超时，把 lastTiming 落在 timeout
      const p1 = agent.fetchAgentJson('第一句');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p1;
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');

      const p2 = agent.fetchAgentJson('第二句'); // 真在途
      const r3 = await agent.fetchAgentJson('第三句'); // 被互斥直接挡回
      expect(r3).toBeNull();
      const t = agent.getLastAgentTiming();
      expect(t.degraded).toBe('skip'); // 本次没超时，不许报 timeout
      expect(t.elapsedMs).toBe(0); // 没等就返回是实情

      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p2;
    } finally {
      jest.useRealTimers();
    }
  });

  it('F3 dropped_count 类型收口：布尔/非数字串/null → 0，数字与数字字符串仍认', async () => {
    const { agent } = loadAgentAndLedger();
    const one = [{ direction: 'expense', amount_cents: 100 }];
    const mk = (dc: any) => JSON.stringify({ intent: 'multi', entries: one, dropped_count: dc });
    const run = async (c: string): Promise<any> => {
      mockStreamImpl = (call) => call.handlers.onReply!(c);
      return agent.fetchAgentJson('午饭三十五');
    };

    expect((await run(mk(true))).droppedCount).toBe(0); // Number(true)===1 会虚报 1 笔
    expect((await run(mk(false))).droppedCount).toBe(0);
    expect((await run(mk(null))).droppedCount).toBe(0);
    expect((await run(mk('abc'))).droppedCount).toBe(0);
    expect((await run(mk(''))).droppedCount).toBe(0);
    // 收口不能改红既有契约（盲测 BL-E7）
    expect((await run(mk('3'))).droppedCount).toBe(3);
    expect((await run(mk(1.9))).droppedCount).toBe(1);
    expect((await run(mk(-1))).droppedCount).toBe(0);
  });

  it('F5 dropped_count 字符串白名单：hex/bin/科学计数/带单位一律 0（Number() 会认它们）', async () => {
    // 复核方 rd-tester-2 指出：`Number('0x10')===16` / `'0b11'===3` / `'1e3'===1000`，
    // 与「纯数字字符串」口径不符；这里用 `^\d+(\.\d+)?$` 白名单钉住，顺带守住 BL-E7 的 '2'→2。
    const { agent } = loadAgentAndLedger();
    const one = [{ direction: 'expense', amount_cents: 100 }];
    const mk = (dc: any) => JSON.stringify({ intent: 'multi', entries: one, dropped_count: dc });
    const run = async (c: string): Promise<any> => {
      mockStreamImpl = (call) => call.handlers.onReply!(c);
      return agent.fetchAgentJson('午饭三十五');
    };

    expect((await run(mk('0x10'))).droppedCount).toBe(0);
    expect((await run(mk('0b11'))).droppedCount).toBe(0);
    expect((await run(mk('1e3'))).droppedCount).toBe(0);
    expect((await run(mk('2件'))).droppedCount).toBe(0);
    expect((await run(mk(' 2 '))).droppedCount).toBe(2); // 两端空白容忍
    expect((await run(mk('2.7'))).droppedCount).toBe(2); // 小数照 BL-E7 取整
    expect((await run(mk('-1'))).droppedCount).toBe(0); // 负数字符串不算
  });

  it('F4 空白输入必须清掉上一次的 timeout 旁路（否则把「没发请求」误报成「agent 超时」）', async () => {
    const { agent } = loadAgentAndLedger();
    jest.useFakeTimers();
    try {
      // 先造一次真超时，让 lastTiming 落在 timeout / 2500ms
      const p1 = agent.fetchAgentJson('第一句');
      jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
      await p1;
      expect(agent.getLastAgentTiming().degraded).toBe('timeout');

      // 空白输入：agent 根本没跑 ⇒ 旁路位必须归零，不能沿用 2500ms/timeout
      const r = await agent.fetchAgentJson('   ');
      expect(r).toBeNull();
      expect(mockStreamCalls).toHaveLength(1); // 没发第二条 stream
      const t = agent.getLastAgentTiming();
      expect(t.degraded).toBe('none'); // BL-C5 口径也是 none，未改断言
      expect(t.elapsedMs).toBe(0); // 关键：不是上一次的 2500
    } finally {
      jest.useRealTimers();
    }
  });

  describe('F2 页面 logTiming 的 skip 文案', () => {
    let capturedPage: any = null;

    function makePage(): any {
      const page: any = { ...capturedPage };
      page.data = JSON.parse(JSON.stringify(capturedPage.data));
      page.setData = (patch: any) => Object.assign(page.data, patch);
      return page;
    }

    beforeEach(() => {
      jest.resetModules();
      capturedPage = null;
      (global as any).Page = (cfg: any) => {
        capturedPage = cfg;
      };
      require('../packageLedger/pages/ledger/index/index.ts');
      jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
      delete (global as any).Page;
    });

    it('在途互斥跳过 → 打 fallback=skip，不与 fallback=timeout 混', async () => {
      require('../services/ledger').__setAgentEnabledForTest(true);
      const agent = require('../services/ledger-agent');
      const page = makePage();
      jest.useFakeTimers();
      try {
        const p1 = agent.fetchAgentJson('第一句');
        jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS); // 先落一次 timeout
        await p1;
        const p2 = agent.fetchAgentJson('第二句');
        await agent.fetchAgentJson('第三句'); // 被互斥挡回

        page._tVoice = Date.now() - 2000;
        page._tText = Date.now() - 1000;
        page.logTiming();
        expect(String(page.data.timing)).toMatch(/fallback=skip/);
        expect(String(page.data.timing)).not.toMatch(/fallback=timeout/);

        jest.advanceTimersByTime(agent.AGENT_TIMEOUT_MS);
        await p2;
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
