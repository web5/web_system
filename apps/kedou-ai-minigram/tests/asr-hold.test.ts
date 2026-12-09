/// <reference types="node" />
/// <reference types="jest" />
// tests/asr-hold.test.ts
// 「按住说话」生命周期 TDD —— 防回归用。
//
// 事故原型（2026-10-11 真机）：授权是异步的（首次还会弹系统授权框），旧实现在 await
// 期间状态仍是 idle，于是「点一下」松手后 touchend 判定「不在录音中」直接 return，
// 等授权回来录音才启动且无人收尾 → 浮层一直挂着，长按语义被架空。
//
// 本文件锁死三条不变量：
//   ① 按下即入 preparing（同步，不等 await）
//   ② preparing 期间松手 / 被系统打断 → 不开麦、不残留录音态
//   ③ 按住到授权完成再松手 → 正常开麦并识别

jest.mock('../services/agent-stream', () => ({ getApiBase: () => 'https://dev.kedouai.com' }));
jest.mock('../utils/request', () => ({ getToken: () => 'tk', isLoggedOut: () => false }));
jest.mock('../services/tts', () => ({ stopSpeak: jest.fn() }));

type StopCb = (res: { duration: number; tempFilePath: string }) => void;

interface RecorderMock {
  start: jest.Mock;
  stop: jest.Mock;
  onStop: (cb: StopCb) => void;
  onError: (cb: () => void) => void;
}

let recorder: RecorderMock;
let stopCb: StopCb | null = null;
/** 录音器 onError 回调（A1a 新增：失败原因旁路要能读到 recorder 分支） */
let errorCb: (() => void) | null = null;
/** 授权回调延迟（ms）：0 = 已授权过，50 = 首次弹系统授权框的耗时量级 */
let authorizeDelay = 0;
let recognizedText = '你好，帮我写周报';

function installWx(): void {
  recorder = {
    start: jest.fn(),
    stop: jest.fn(),
    onStop: (cb) => {
      stopCb = cb;
    },
    onError: (cb) => {
      errorCb = cb;
    },
  };
  (global as any).wx = {
    getRecorderManager: () => recorder,
    authorize: jest.fn((o: any) => {
      if (authorizeDelay > 0) setTimeout(() => o.success(), authorizeDelay);
      else o.success();
    }),
    getSetting: jest.fn((o: any) => o.success({ authSetting: {} })),
    showToast: jest.fn(),
    getFileSystemManager: () => ({ readFile: (o: any) => o.success({ data: 'BASE64' }) }),
    request: jest.fn((o: any) => o.success({ statusCode: 200, data: { text: recognizedText } })),
    // 刻意不提供 getPrivacySetting / requirePrivacyAuthorize：
    // 老基础库分支 → ensurePrivacy 按「已授权」放行，本文件只测录音生命周期
  };
}

/** 每次用干净模块：asr 内部有 privacyOk / authOk 会话级缓存 */
function loadAsr(): any {
  let m: any;
  jest.isolateModules(() => {
    m = require('../services/asr');
  });
  return m;
}

describe('按住说话生命周期（services/asr）', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    authorizeDelay = 0;
    stopCb = null;
    recognizedText = '你好，帮我写周报';
    installWx();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete (global as any).wx;
    jest.clearAllMocks();
  });

  it('按下即同步进入 preparing（授权还没回来也要有状态）', async () => {
    authorizeDelay = 50;
    const asr = loadAsr();
    const p = asr.startAsr();
    expect(asr.getAsrState().phase).toBe('preparing');
    await asr.releaseAsr();
    await jest.advanceTimersByTimeAsync(200);
    await p;
  });

  it('授权未回来就松手 → 不开麦、状态归位（点一下不该弹出录音浮层）', async () => {
    authorizeDelay = 50;
    const asr = loadAsr();
    const p = asr.startAsr();
    await expect(asr.releaseAsr()).resolves.toBeNull();
    await jest.advanceTimersByTimeAsync(200);
    await p;
    expect(recorder.start).not.toHaveBeenCalled();
    expect(asr.getAsrState().phase).toBe('idle');
  });

  it('preparing 期间被系统打断（touchcancel / 页面卸载）→ 同样不开麦', async () => {
    authorizeDelay = 50;
    const asr = loadAsr();
    const p = asr.startAsr();
    asr.cancelAsr();
    await jest.advanceTimersByTimeAsync(200);
    await p;
    expect(recorder.start).not.toHaveBeenCalled();
    expect(asr.getAsrState().phase).toBe('idle');
  });

  it('按住到授权完成再松手 → 开麦并识别，结果回填输入框', async () => {
    authorizeDelay = 0;
    const asr = loadAsr();
    await expect(asr.startAsr()).resolves.toBe(true);
    expect(asr.getAsrState().phase).toBe('recording');
    expect(recorder.start).toHaveBeenCalledTimes(1);

    const p = asr.releaseAsr();
    expect(recorder.stop).toHaveBeenCalledTimes(1);
    stopCb?.({ duration: 1200, tempFilePath: '/tmp/a.mp3' });
    await expect(p).resolves.toBe('你好，帮我写周报');
    expect(asr.getAsrState().phase).toBe('idle');
  });

  it('录音太短（<500ms）→ 不回填，提示改为「按住」语义', async () => {
    authorizeDelay = 0;
    const asr = loadAsr();
    await asr.startAsr();
    const p = asr.releaseAsr();
    stopCb?.({ duration: 120, tempFilePath: '/tmp/a.mp3' });
    await expect(p).resolves.toBeNull();
    expect((global as any).wx.showToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: '按住麦克风说话，松手识别' }),
    );
  });

  it('onStop 迟迟不回 → 4s 看门狗强制收尾（不变量 4：浮层必归 idle）', async () => {
    authorizeDelay = 0;
    const asr = loadAsr();
    await asr.startAsr();
    const p = asr.releaseAsr();
    expect(recorder.stop).toHaveBeenCalledTimes(1);
    // 刻意不触发 stopCb：模拟真机 onStop 丢失
    await jest.advanceTimersByTimeAsync(4000);
    await expect(p).resolves.toBeNull();
    expect(asr.getAsrState().phase).toBe('idle');
    expect((global as any).wx.showToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: '没收到录音结果，请再试一次' }),
    );
  });
});

/**
 * 失败原因只读旁路（A1a 新增 `getLastAsrFailure()`）。
 *
 * 为什么要锁：页面层的 S7 `unclear` / `offline` 两子态、S8 三因分流都靠这个标记，
 * 一旦它被改成「随便 resolve(null)」，页面只能在文案上猜，失败态就必然做错。
 * 同时锁两条不变量不许破：① 返回值仍是 `null`（不改既有语义）；② 新一次录音必须清零。
 */
describe('失败原因旁路（getLastAsrFailure）', () => {
  type Mode = 'ok' | 'empty' | '503' | 'fail';
  let mode: Mode = 'ok';

  beforeEach(() => {
    jest.useFakeTimers();
    authorizeDelay = 0;
    stopCb = null;
    errorCb = null;
    mode = 'ok';
    installWx();
    // 覆盖默认的「一定成功」mock：按 mode 产出四种失败
    (global as any).wx.request = jest.fn((o: any) => {
      if (mode === 'fail') {
        o.fail();
        return;
      }
      if (mode === '503') {
        o.success({ statusCode: 503, data: { message: '未配置' } });
        return;
      }
      o.success({ statusCode: 200, data: { text: mode === 'empty' ? '   ' : '今天午饭 35 元' } });
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    delete (global as any).wx;
    jest.clearAllMocks();
  });

  /** 完整走一次「按住 → 松手 → onStop → 识别」 */
  async function holdOnce(asr: any): Promise<string | null> {
    await asr.startAsr();
    const p = asr.releaseAsr();
    stopCb?.({ duration: 1200, tempFilePath: '/tmp/a.mp3' });
    return p;
  }

  it('200 但文本为空 → empty（没听清，不是网络）', async () => {
    mode = 'empty';
    const asr = loadAsr();
    await expect(holdOnce(asr)).resolves.toBeNull();
    expect(asr.getLastAsrFailure()).toBe('empty');
  });

  it('503 → unconfigured（服务未开通，重试无意义）', async () => {
    mode = '503';
    const asr = loadAsr();
    await expect(holdOnce(asr)).resolves.toBeNull();
    expect(asr.getLastAsrFailure()).toBe('unconfigured');
  });

  it('请求层失败 → network', async () => {
    mode = 'fail';
    const asr = loadAsr();
    await expect(holdOnce(asr)).resolves.toBeNull();
    expect(asr.getLastAsrFailure()).toBe('network');
  });

  it('录音器 onError → recorder', async () => {
    const asr = loadAsr();
    await asr.startAsr();
    errorCb?.();
    expect(asr.getLastAsrFailure()).toBe('recorder');
    expect(asr.getAsrState().phase).toBe('idle');
  });

  it('录音 <500ms（点了一下）→ tooshort，与「没听清」分开', async () => {
    const asr = loadAsr();
    await asr.startAsr();
    const p = asr.releaseAsr();
    stopCb?.({ duration: 120, tempFilePath: '/tmp/a.mp3' });
    await expect(p).resolves.toBeNull();
    expect(asr.getLastAsrFailure()).toBe('tooshort');
  });

  it('新一次录音必须清零：读到的是「这一次」的原因，不是上一次的', async () => {
    mode = 'fail';
    const asr = loadAsr();
    await expect(holdOnce(asr)).resolves.toBeNull();
    expect(asr.getLastAsrFailure()).toBe('network');

    mode = 'ok';
    await asr.startAsr();
    expect(asr.getLastAsrFailure()).toBeNull();
    const p = asr.releaseAsr();
    stopCb?.({ duration: 1200, tempFilePath: '/tmp/a.mp3' });
    await expect(p).resolves.toBe('今天午饭 35 元');
    expect(asr.getLastAsrFailure()).toBeNull();
  });
});

/**
 * 60s 上限自动停的结果接收（A1 修复）。
 *
 * 缺陷原型（2026-12-09 代码定性）：`startAsr` 的 tick 到点 `void stopAsr()`，
 * 该 Promise 无人 await → 文本被 resolve 进虚空；页面只看到
 * recording→recognizing→idle，于是「说了 60 秒，一个字没记上」，浮层还得靠猜 seconds 收。
 *
 * 本组锁四条：
 *   ① 自动停的文本必须能经 onAsrAutoResult 送达（这条修好前必红）
 *   ② 松手路径（releaseAsr）绝不广播 —— 否则同一次识别会被两个入口各记一笔
 *   ③ 自动停但识别失败 → 不广播；idle 状态带 autoStopped，页面据此提示而不是静默关浮层
 *   ④ 下一轮录音开始即清零 autoStopped
 */
describe('60s 上限自动停（无页面 await 的结果广播）', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    authorizeDelay = 0;
    stopCb = null;
    errorCb = null;
    installWx();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete (global as any).wx;
    jest.clearAllMocks();
  });

  /** 让 readFile → postAsr → finish 这条 Promise 链跑完（fake timers 下要显式冲微任务） */
  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await jest.advanceTimersByTimeAsync(0);
  }

  /** 一路按住到 60s（tick 会自己发起 stopAsr），返回触发自动停后的状态 */
  async function holdToLimit(asr: any) {
    await asr.startAsr();
    await jest.advanceTimersByTimeAsync(60000);
    return asr.getAsrState();
  }

  it('到点自动停 → 文本经 onAsrAutoResult 送达，状态归 idle 且带 autoStopped', async () => {
    const asr = loadAsr();
    const got: string[] = [];
    const off = asr.onAsrAutoResult((t: string) => got.push(t));

    const st = await holdToLimit(asr);
    expect(st.phase).toBe('recording'); // 等 onStop，还没进识别
    expect(st.autoStopped).toBe(true);

    stopCb?.({ duration: 60000, tempFilePath: '/tmp/a.mp3' });
    await flush();

    expect(got).toEqual(['你好，帮我写周报']);
    const after = asr.getAsrState();
    expect(after.phase).toBe('idle');
    expect(after.autoStopped).toBe(true); // 提示要用，下一轮才清
    off();
  });

  it('松手路径不广播 —— 否则同一次识别被两个入口各记一笔', async () => {
    const asr = loadAsr();
    const spy = jest.fn();
    asr.onAsrAutoResult(spy);

    await asr.startAsr();
    const p = asr.releaseAsr();
    stopCb?.({ duration: 1200, tempFilePath: '/tmp/a.mp3' });
    await expect(p).resolves.toBe('你好，帮我写周报');
    await flush();

    expect(spy).not.toHaveBeenCalled();
    expect(asr.getAsrState().autoStopped).toBe(false);
  });

  it('自动停但识别为空 → 不广播，失败原因仍是 empty，idle 带 autoStopped', async () => {
    const asr = loadAsr();
    const spy = jest.fn();
    asr.onAsrAutoResult(spy);
    (global as any).wx.request = jest.fn((o: any) =>
      o.success({ statusCode: 200, data: { text: '   ' } }),
    );

    await holdToLimit(asr);
    stopCb?.({ duration: 60000, tempFilePath: '/tmp/a.mp3' });
    await flush();

    expect(spy).not.toHaveBeenCalled();
    expect(asr.getLastAsrFailure()).toBe('empty');
    expect(asr.getAsrState().phase).toBe('idle');
    expect(asr.getAsrState().autoStopped).toBe(true);
  });

  it('退订后不再收到（页面 onHide 必须能摘掉）', async () => {
    const asr = loadAsr();
    const spy = jest.fn();
    const off = asr.onAsrAutoResult(spy);
    off();

    await holdToLimit(asr);
    stopCb?.({ duration: 60000, tempFilePath: '/tmp/a.mp3' });
    await flush();

    expect(spy).not.toHaveBeenCalled();
  });

  it('下一轮录音开始即清零 autoStopped', async () => {
    const asr = loadAsr();
    await holdToLimit(asr);
    stopCb?.({ duration: 60000, tempFilePath: '/tmp/a.mp3' });
    await flush();

    await asr.startAsr();
    expect(asr.getAsrState().phase).toBe('recording');
    expect(asr.getAsrState().autoStopped).toBe(false);
  });
});
