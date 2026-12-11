/// <reference types="node" />
/// <reference types="jest" />
// tests/asr-privacy-guard.test.ts
// 收口批 · **M4 守护**：`services/asr` 的隐私授权入口必须真被调用。
//
// 复核实证：把 `services/asr.ts:189` 的 `requirePrivacyAuthorize` 摘掉，跑全部 12 个账本套件
// **仍全绿** —— 因为现有用例都刻意不提供 `getPrivacySetting`/`requirePrivacyAuthorize`
// （走「老基础库 → 放行」分支，见 `asr-hold.test.ts:68-70`），隐私链路从未被覆盖。
// 本文件专门把这条链路走一遍。
//
// 为什么单独一个文件：页面测试必须 `jest.mock('../services/asr')`，而这里测的正是 asr **真实现**；
// 同一文件里 mock 与真实现互斥（首版放一起，两个用例拿到的是 mock ⇒ 假红）。
//
// ⚠️ `export {}` 不能删（否则 TS 按全局脚本处理 ⇒ TS2451）。

jest.mock('../utils/request', () => ({ getToken: () => 'tk', isLoggedOut: () => false }));
jest.mock('../services/tts', () => ({ stopSpeak: jest.fn() }));
jest.mock('../services/agent-stream', () => ({ getApiBase: () => 'https://dev.kedouai.com' }));

/** 每次用干净模块：asr 内部有 privacyOk / authOk 会话级缓存 */
function loadAsr(): any {
  let m: any;
  jest.isolateModules(() => {
    m = require('../services/asr');
  });
  return m;
}

function baseWx(extra: Record<string, any>): any {
  return {
    getRecorderManager: () => ({ start: jest.fn(), stop: jest.fn(), onStop: jest.fn(), onError: jest.fn() }),
    authorize: jest.fn((o: any) => o.success()),
    getSetting: jest.fn((o: any) => o.success({ authSetting: { 'scope.record': true } })),
    showToast: jest.fn(),
    getFileSystemManager: () => ({ readFile: (o: any) => o.success({ data: 'BASE64' }) }),
    request: jest.fn((o: any) => o.success({ statusCode: 200, data: { text: '午饭三十五' } })),
    ...extra,
  };
}

afterEach(() => {
  delete (global as any).wx;
});

describe('M4 · 隐私授权入口（requirePrivacyAuthorize）不许被摘掉', () => {
  it('needAuthorization=true ⇒ requirePrivacyAuthorize 被调用 1 次，startAsr 继续开麦', async () => {
    const requireAuth = jest.fn((o: any) => o.success());
    (global as any).wx = baseWx({
      getPrivacySetting: jest.fn((o: any) => o.success({ needAuthorization: true })),
      requirePrivacyAuthorize: requireAuth,
    });
    const asr = loadAsr();

    const ok = await asr.startAsr();

    expect(requireAuth).toHaveBeenCalledTimes(1);
    expect(ok).toBe(true);
    expect(asr.getAsrState().phase).toBe('recording');
    asr.cancelAsr(); // 别让单例留着录音态
  });

  it('隐私被拒 ⇒ startAsr 返回 false 且 getLastAsrFailure()==="privacy"（页面据此开隐私整页）', async () => {
    (global as any).wx = baseWx({
      getPrivacySetting: jest.fn((o: any) => o.success({ needAuthorization: true })),
      requirePrivacyAuthorize: jest.fn((o: any) => o.fail({ errMsg: 'deny' })),
    });
    const asr = loadAsr();

    // silentAuth=true：asr 层不自己弹 toast，把原因交给页面自绘（R31/R32 口径）
    const ok = await asr.startAsr({ silentAuth: true });

    expect(ok).toBe(false);
    expect(asr.getLastAsrFailure()).toBe('privacy');
    expect((global as any).wx.showToast).not.toHaveBeenCalled();
  });

  it('对照：needAuthorization=false ⇒ 不弹授权框，直接开麦（不是「每次都弹」）', async () => {
    const requireAuth = jest.fn((o: any) => o.success());
    (global as any).wx = baseWx({
      getPrivacySetting: jest.fn((o: any) => o.success({ needAuthorization: false })),
      requirePrivacyAuthorize: requireAuth,
    });
    const asr = loadAsr();

    const ok = await asr.startAsr();

    expect(requireAuth).toHaveBeenCalledTimes(0);
    expect(ok).toBe(true);
    asr.cancelAsr();
  });
});

export {};
