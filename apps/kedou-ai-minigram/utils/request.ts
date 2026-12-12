/**
 * 网络请求工具 — 封装 wx.request
 * 自动携带 JWT Token，401 时触发重新登录
 */

import { API_TIMEOUT } from './constants';

const TOKEN_KEY = 'access_token';
const REFRESH_TOKEN_KEY = 'refresh_token';
/** 用户主动退出的标志位：与「token 过期」区分 —— 此状态下不得自动重新登录 */
const LOGGED_OUT_KEY = 'account_logged_out';

/** 取 wx 全局 app 实例 — 优先 storage 兜底，避开异步栈里 wx.getApp 抛 "not a function" */
function getAppInstance(): IAppOption | null {
  // 1) 优先从 storage 拿（app.ts onLaunch 时写入）
  try {
    const cached = wx.getStorageSync('api_base');
    if (cached) {
      // 复刻一个最小 app 对象（仅供 token 同步使用）
      const tok = wx.getStorageSync('access_token') || '';
      return { globalData: { apiBase: cached, token: tok } } as unknown as IAppOption;
    }
  } catch {}
  // 2) 兜底再尝试 wx.getApp / getApp（带异常兜住）
  try {
    const fn = (wx as any).getApp;
    if (typeof fn === 'function') return fn() as IAppOption;
  } catch {}
  try {
    if (typeof getApp === 'function') return (getApp as any)() as IAppOption;
  } catch {}
  return null;
}

/** 取 apiBase：优先 storage，兜底 wx.getApp，避开反复调用栈溢出风险 */
function getApiBase(): string {
  try {
    const cached = wx.getStorageSync('api_base');
    if (cached) return cached;
  } catch {}
  const app = getAppInstance();
  return app?.globalData?.apiBase || '';
}

/** 从 storage 读取 token */
export function getToken(): string {
  return wx.getStorageSync(TOKEN_KEY) || '';
}

/** 从 storage 读取 refreshToken */
export function getRefreshToken(): string {
  return wx.getStorageSync(REFRESH_TOKEN_KEY) || '';
}

/** 保存 token 到 storage（globalData.token 是冗余同步，已去掉以避免依赖 wx.getApp） */
export function setToken(accessToken: string, refreshToken?: string): void {
  wx.setStorageSync(TOKEN_KEY, accessToken);
  if (refreshToken) {
    wx.setStorageSync(REFRESH_TOKEN_KEY, refreshToken);
  }
}

/** 清除 token */
export function clearToken(): void {
  wx.removeStorageSync(TOKEN_KEY);
  wx.removeStorageSync(REFRESH_TOKEN_KEY);
}

/** 是否处于「用户主动退出」状态（区别于 token 过期：此状态不自动重登） */
export function isLoggedOut(): boolean {
  try {
    return wx.getStorageSync(LOGGED_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

/** 设置 / 清除主动退出标志 */
export function setLoggedOut(v: boolean): void {
  try {
    if (v) wx.setStorageSync(LOGGED_OUT_KEY, '1');
    else wx.removeStorageSync(LOGGED_OUT_KEY);
  } catch {}
}

/**
 * 登录确保器：由 services/auth.ts 在模块加载时注入（见 setLoginEnsurer 调用处）。
 * 这里用「注入钩子」而非直接 import auth.ts，是为了打破 request↔auth 的循环依赖：
 * auth.ts import 本文件的 setToken 等，本文件若再 import auth.ts 会成环。
 */
type LoginEnsurer = () => Promise<boolean>;

let loginEnsurer: LoginEnsurer | null = null;

/** 注入登录确保器（services/auth.ts 调用一次） */
export function setLoginEnsurer(fn: LoginEnsurer): void {
  loginEnsurer = fn;
}

interface RequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  data?: any;
  header?: Record<string, string>;
  /** 是否静默处理 401（不触发重新登录） */
  silent?: boolean;
  /** 超时时间（毫秒），默认 API_TIMEOUT.DEFAULT */
  timeout?: number;
}

/**
 * 未登录（本地无 token）的**可区分**错误码 / 错误类型。
 *
 * D2（2026-12-11 修复）：原来直接 `throw new Error('NOT_LOGGED_IN')` —— message 里虽然写了原因，
 * 但**没有 `code` 字段**，上层 `asFailure(err).code` 拿到 `undefined`，无法与「服务端 500 / 网络 fail」
 * 区分，只能落进笼统的「这句没记上」。
 *
 * 码值刻意用**字符串**而非数字：数字码段（如 4010）属后端错误码契约，前端不得私占/杜撰；
 * 本地态用字符串码天然不会与任何服务端数字码冲突。
 */
export const ERR_NOT_LOGGED_IN = 'NOT_LOGGED_IN';

/** 本地未登录错误：`code` 可被上层 `asFailure()` 直接取到 */
export class NotLoggedInError extends Error {
  readonly code = ERR_NOT_LOGGED_IN;
  constructor() {
    super(ERR_NOT_LOGGED_IN);
    this.name = 'NotLoggedInError';
  }
}

/** 通用请求方法 */
export async function request<T = any>(options: RequestOptions): Promise<T> {
  // 优先 storage 读 baseUrl（避免 wx.getApp 在异步栈里抛错）
  const baseUrl = getApiBase();
  if (!baseUrl) {
    throw new Error('应用未初始化，请稍后重试或重启小程序');
  }

  // 首次启动时 App.onLaunch 的 autoLogin 是异步的，首屏页面请求可能早于登录完成；
  // 无 token 时先「确保登录」再发请求，避免发出无 token 请求 → 401 → 误触发掉线。
  // ⚠️ 用户已主动退出时不自动重登，否则「退出登录」点了等于没点。
  if (!getToken() && !isLoggedOut() && loginEnsurer) {
    await loginEnsurer();
  }
  const token = getToken();
  if (!token) {
    // 未登录（含主动退出态）：不发无 token 请求，交由上层引导登录。
    // 抛 NotLoggedInError（带 code）而非裸 Error，上层才能区分「没登录」与「服务端错」。
    throw new NotLoggedInError();
  }

  return new Promise((resolve, reject) => {
    wx.request({
      url: `${baseUrl}${options.url}`,
      method: options.method || 'GET',
      data: options.data,
      timeout: options.timeout ?? API_TIMEOUT.DEFAULT,
      header: {
        'Content-Type': 'application/json',
        // 强制不压缩：gateway 启用了 compression，但 wx.request 在开发者工具对 gzip 响应解析失败
        // (Failed to load response data)。identity 表示不压缩，gateway 会返回明文。
        'Accept-Encoding': 'identity',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.header,
      },
      success(res) {
        // 成功判据统一 2xx（不只 200）：201 Created / 204 No Content 都是合法成功。
        // 与 services/auth.ts:95 的 `>= 200 && < 300` 同口径；304 Not Modified 属未变更，
        // 业务 body 拿不到，仍走失败分支（不得放宽为「所有 3xx」）。
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data as T);
        } else if (res.statusCode === 401) {
          // 仅当「本次请求携带的 token」仍等于当前存储的 token 才清除：
          // 防止登录完成前发出的旧请求在登录后返回 401，把刚写入的新 token 误清（启动竞态）。
          if (token && token === getToken()) {
            clearToken();
          }
          if (!options.silent) {
            if (isLoggedOut()) {
              // 已主动退出：不自动重登、不跳欢迎页（欢迎页无登录入口），只提示需要登录
              wx.showToast({ title: '请先登录', icon: 'none' });
            } else {
              wx.showToast({ title: '登录已过期，请重新登录', icon: 'none' });
              // 通知各页弹登录墙（login-gate：静默 wx.login 一键恢复）。
              // 禁 reLaunch 回首页：会清空整个页面栈——用户从任何页进来都被弹回首页，
              // 且此后右滑返回永远回首页（栈已脏，「对话页右滑始终回首页」的元凶）。
              try {
                (getApp() as any)?.eventBus?.emit('auth:expired');
              } catch {
                // getApp 不可用（极早期）：放弃广播，页面 onShow 仍会兜底刷新登录态
              }
            }
          }
          reject(res);
        } else {
          const data = res.data as any;
          const msg = data?.message || `请求失败 (${res.statusCode})`;
          if (!options.silent) wx.showToast({ title: msg, icon: 'none' });
          reject(res);
        }
      },
      fail(err) {
        if (!options.silent) wx.showToast({ title: '网络请求失败', icon: 'none' });
        reject(err);
      },
    });
  });
}

/** GET 快捷方法 */
export function get<T = any>(url: string, data?: any): Promise<T> {
  return request<T>({ url, method: 'GET', data });
}

/** POST 快捷方法 */
export function post<T = any>(url: string, data?: any): Promise<T> {
  return request<T>({ url, method: 'POST', data });
}

/** PUT 快捷方法 */
export function put<T = any>(url: string, data?: any): Promise<T> {
  return request<T>({ url, method: 'PUT', data });
}

/** DELETE 快捷方法 */
export function del<T = any>(url: string): Promise<T> {
  return request<T>({ url, method: 'DELETE' });
}
