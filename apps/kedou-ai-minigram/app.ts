import { ensureLogin, isLoggedIn } from './services/auth';
import { isLoggedOut } from './utils/request';
import { currentClass, applyFromServer } from './utils/appearance';

/**
 * 后端地址按运行环境切换（wx.getAccountInfoSync().miniProgram.envVersion）：
 * - 开发者工具：dev.kedouai.com（与 develop/trial 同环境，走公网网关）
 * - develop 开发版 / trial 体验版：dev 环境公网网关 https://dev.kedouai.com
 * - release 正式版：生产域名 https://kedouai.com
 * 老基础库不支持 getAccountInfoSync 时兜底 dev（宁可连错环境也不白屏）。
 *
 * 合法域名：dev.kedouai.com 与 kedouai.com 均需在公众平台「request 合法域名」中登记。
 */
const IS_DEVTOOLS = (() => {
  try {
    return wx.getSystemInfoSync().platform === 'devtools';
  } catch {
    return false;
  }
})();

function resolveApiBase(): string {
  if (IS_DEVTOOLS) return 'https://dev.kedouai.com';
  try {
    const env = wx.getAccountInfoSync()?.miniProgram?.envVersion;
    if (env === 'release') return 'https://kedouai.com';
    // 'develop' | 'trial' 一律连 dev
  } catch {
    // 老基础库无该 API，走下面兜底
  }
  return 'https://dev.kedouai.com';
}

/**
 * 事件总线的订阅表。
 * 放模块级而非挂在 eventBus 对象上：App({}) 对象字面量里方法中的 `this` 被推断成 App 实例，
 * 在 eventBus 内部访问 this._handlers 会被判「实例上无此属性」（TS2339）。订阅表本就是
 * 单例（整个小程序一份），移到模块级语义不变且类型干净。
 */
const EVENT_HANDLERS: Record<string, Array<(payload?: unknown) => void>> = {};

App<IAppOption>({
  onLaunch() {
    // 把 apiBase 同步落到 storage，供后续请求绕过 wx.getApp 直接读，
    // 避免某些异步栈里 wx.getApp 调用抛错或栈溢出
    try {
      wx.setStorageSync('api_base', this.globalData.apiBase);
    } catch {}
    // 界面偏好跟账号走：登录态就绪后以服务端为准收敛本地。
    // 未登录 / 断网一律保持本地值，不打扰用户。
    // 口径：specs/radius-style-dual/page-spec-pref-sync.md §4.2
    void (async () => {
      try {
        await this.autoLogin();
        if (isLoggedIn()) {
          await applyFromServer();
          return;
        }
        // D1（2026-12-11 修复）：自动登录失败**不再静默**，给一次可感知反馈。
        //
        // 🔴 修法假设订正（后来人必读）：**不要**把 toast 加进下面的 catch 分支 ——
        //    `autoLogin()` → `ensureLogin()` 内部已经 `.catch(() => false)`（见 services/auth.ts），
        //    **登录失败不抛异常**，所以 catch 是**死代码**，往里面加提示 = 加了等于没加。
        //    真正生效的判定点是这里：await 结束后用 `isLoggedIn()` 看结果。
        //
        // 不打扰用户主动退出：`isLoggedOut()` 为真时不弹（否则「退出登录」后每次冷启动都弹一次，
        // 等于把退出做成了无效操作）。
        if (!isLoggedOut()) {
          // 延迟到首帧后再弹：onLaunch 阶段页面还没渲染，此刻 showToast 会被吞掉。
          setTimeout(() => {
            wx.showToast({ title: '登录未完成，点「微信一键登录」重试', icon: 'none', duration: 3000 });
          }, 600);
        }
      } catch {
        // 保持本地值
      }
    })();
  },

  /** 圆角风格：当前页面根节点应叠加的 class（各页 onShow 调用，口径 specs/radius-style-dual §4.2） */
  radiusClassOf() {
    return currentClass();
  },

  /**
   * 极简事件总线：跨页面广播（页面栈内任意页可收）。
   * 当前承载 `auth:expired`：request 层 401 清 token 后广播，各页收信 setData
   * loggedIn=false 弹出登录墙（login-gate）——替代旧方案 reLaunch 回首页
   * （会清空整个页面栈，导致用户「被弹回首页」且右滑返回永远回首页）。
   */
  eventBus: {
    on(event: string, handler: (payload?: unknown) => void) {
      const list = EVENT_HANDLERS[event] || (EVENT_HANDLERS[event] = []);
      list.push(handler);
    },
    off(event: string, handler: (payload?: unknown) => void) {
      const list = EVENT_HANDLERS[event];
      if (!list) return;
      EVENT_HANDLERS[event] = list.filter((h) => h !== handler);
    },
    emit(event: string, payload?: unknown) {
      const list = EVENT_HANDLERS[event];
      if (!list) return;
      // 快照遍历：回调里可能再 off 自己（页面 onUnload 注销），避免改动正在遍历的数组
      list.slice().forEach((h) => h(payload));
    },
  },

  /** 启动时自动登录（已有 token 则跳过，避免覆盖本地测试 token） */
  async autoLogin() {
    if (isLoggedIn()) {
      return;
    }
    // 走 ensureLogin（单例）：与首屏请求触发的登录共用同一次，避免并发重复 wx.login
    await ensureLogin();
  },

  globalData: {
    userInfo: null,
    token: '',
    refreshToken: '',
    apiBase: resolveApiBase(),
    bianbianOrigin: undefined,
    bianbianDesc: undefined,
    bianbianResult: undefined,
  },
});
