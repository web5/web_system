/**
 * 语音识别（ASR）服务 — 按住说话、松手识别
 *
 * 链路：RecorderManager 录音（16k mp3）→ 本地文件转 base64
 *      → gateway `POST /api/ai/asr`（JSON，复用现成链路，不走请求体二进制透传）
 *      → ai-service `AsrService` → 腾讯云一句话识别 → 文本。
 *
 * 与朗读（services/tts）的协同：**开始录音前必须 stopSpeak()** ——
 * 否则麦克风会收进扬声器正在播的声音，识别结果全是胡话（回声自激）。
 *
 * 用法：
 *   await startAsr()                    // 按住（内部有异步授权，故返回 Promise）
 *   const text = await releaseAsr()     // 松手，返回识别文本（null = 取消/失败）
 *   cancelAsr()                         // 手势取消（B1 起=按住左移过阈值）/ 页面卸载 / 系统打断
 *   onAsrState(cb) 订阅录音态（UI 据此渲染计时/波形/「识别中」）
 *
 * ⚠️ 2026-10-11 修复「点一下也弹录音浮层」：
 *   startAsr 里的隐私协议 + 录音授权是**异步**的（首次还会弹系统授权框，耗时 1s 级）。
 *   旧实现在这段 await 期间状态仍是 idle，于是手指已松开、touchend 判定「不在录音中」
 *   直接 return；等授权回来录音才真正启动 —— 没人再给它 stop，浮层就一直挂着（直到
 *   60s 上限）。表现为「点一下 = 弹出录音浮层停不下来」，长按语义被架空。
 *   修法：按下即同步进入 `preparing` 态，松手（releaseAsr）时若仍在 preparing
 *   → 标记放弃，授权回来后不再启动录音。手指离开 = 结束，才是长按该有的语义。
 */
import { getApiBase } from './agent-stream';
import { getToken, isLoggedOut } from '../utils/request';
import { stopSpeak } from './tts';

const ASR_URL = '/api/ai/asr';

/** 单次录音上限（腾讯云一句话识别 ≤60s，与服务端口径一致） */
const MAX_SECONDS = 60;
/** 最短有效录音：低于此值视为误触 */
const MIN_DURATION_MS = 500;

/**
 * 录音生命周期。
 * - `preparing`：手指已按下，正在走隐私协议 / 录音授权，**尚未**开麦（首次授权耗时 1s 级）
 * - `recording`：已开麦，计时中
 * - `recognizing`：已松手，等云端结果
 * UI 浮层对 preparing / recording / recognizing 都要可见（否则用户以为按下没反应）。
 */
export type AsrPhase = 'idle' | 'preparing' | 'recording' | 'recognizing';

export interface AsrState {
  phase: AsrPhase;
  /** 已录音秒数（仅 recording 时有意义） */
  seconds: number;
  /**
   * 本次是否由 **60s 上限自动停**（而非用户松手）。
   *
   * 为什么要有它：自动停不经过 releaseAsr，页面看不出「是到点了还是用户松了手」；
   * 旧实现里页面只能靠 `seconds >= 59` 猜，一改计时口径就失效。
   * 语义：进入 recording 时为 false；tick 到点触发 stopAsr 时置 true，并保持到
   * 随后的 idle（页面据此给「60 秒到了，请分段说」的提示），下一轮 startAsr 清零。
   */
  autoStopped: boolean;
}

/**
 * 上次失败原因（**只读旁路**，不改 releaseAsr 的既有返回值口径：失败仍然 resolve(null)）。
 *
 * 为什么要有它：所有失败分支都只 `resolve(null)`，页面层拿不到「空文本 / 网络 / 未配置 /
 * 录音器」的区别，S7 的 unclear / offline 两子态、S8 的三因分流就无从判断。
 * 页面读它来选文案，**不许在页面里按 toast 文案猜**。
 *
 * - `empty`        云端回了 200 但文本为空（没听清）
 * - `network`      请求层失败 / 非 200 非 503（网络或服务端错误）
 * - `unconfigured` 503 服务未配置、或端侧缺 baseUrl/音频
 * - `recorder`     录音器 onError / 读文件失败 / onStop 看门狗
 * - `tooshort`     录音 <500ms（点一下而非按住）：这是误触提示，不是「没听清」
 * - `auth-denied`  麦克风权限被用户拒过（`scope.record === false`）⇒ 再按也不会弹窗，只能去设置开（R31）
 * - `auth-system`  微信本身没有系统级麦克风权限（`getAppAuthorizeSetting().microphoneAuthorized === 'denied'`）（R31）
 * - `privacy`      隐私协议未同意（`requirePrivacyAuthorize` 被拒）（R32）
 */
export type AsrFailure =
  | 'empty' | 'network' | 'unconfigured' | 'recorder' | 'tooshort'
  | 'auth-denied' | 'auth-system' | 'privacy';

type StateListener = (s: AsrState) => void;
const listeners = new Set<StateListener>();

/**
 * 「无人 await 的结果」订阅者（60s 到点自动停路径专用）。
 *
 * 背景：`stopAsr()` 的 Promise 由 startAsr 的 tick 内部发起（`void stopAsr()`），
 * 没有任何页面 await 它 —— 文本被 resolve 进虚空，页面只看到 recording→recognizing→idle，
 * 「说了 60 秒，一个字没记上」。chat 页同样受影响。
 *
 * 口径：只有**没有页面等你**的结果才会广播（releaseAsr 路径照旧靠返回值，不会双消费）。
 * 取消 / 失败（text === null）不广播，仍由页面按 idle + 失败原因收尾。
 */
type ResultListener = (text: string) => void;
const resultListeners = new Set<ResultListener>();

let state: AsrState = { phase: 'idle', seconds: 0, autoStopped: false };

let lastFailure: AsrFailure | null = null;

/** 读取上次失败原因（每次 startAsr 会清零）；取消不算失败，读到的仍是 null */
export function getLastAsrFailure(): AsrFailure | null {
  return lastFailure;
}

function setFailure(kind: AsrFailure): void {
  lastFailure = kind;
}

let autoStopped = false;

/**
 * 60s 上限自动停。
 *
 * 直接同步进 `state`（不额外 emit）：置位发生在最后一次 recording emit 之后、
 * recognizing/idle emit 之前，页面只要读 getAsrState() 或等下一个 emit 都能看到。
 * 若只在模块变量上置位、靠读时合成，finish 之后会把「刚发出的 idle」又覆盖回 false。
 */
function markAutoStopped(): void {
  autoStopped = true;
  state = { ...state, autoStopped: true };
}

function emit(next: { phase: AsrPhase; seconds: number }): void {
  state = { phase: next.phase, seconds: next.seconds, autoStopped };
  listeners.forEach((cb) => cb(state));
}

/** 当前状态（UI 初始化时用，避免首帧闪一下） */
export function getAsrState(): AsrState {
  return state;
}

/** 订阅状态变化；返回退订函数（页面 onUnload 调用） */
export function onAsrState(cb: StateListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * 订阅「没有页面 await 的识别文本」（60s 上限自动停）。
 *
 * 用法与 onAsrState 一致，返回退订函数。**必须在 onHide 就退订**：
 * 本服务是模块级单例，页面 A 已隐藏但订阅还在时，页面 B 的自动停结果会串进 A。
 *
 * @returns 退订函数
 */
export function onAsrAutoResult(cb: ResultListener): () => void {
  resultListeners.add(cb);
  return () => {
    resultListeners.delete(cb);
  };
}

let recorder: WechatMiniprogram.RecorderManager | null = null;
let startedAt = 0;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let cancelled = false;
/** 松手后在等识别结果的调用方（releaseAsr / stopAsr 的 Promise） */
let pendingResolve: ((text: string | null) => void) | null = null;
/** 当前 pendingResolve 是否由 tick 自动停发起（= 页面没在等，结果需要广播） */
let pendingAuto = false;

/** 手指是否仍按在麦克风上（同步维护，不等 await） */
let pressed = false;
/** 授权/启动进行中：此时尚未开麦，松手即放弃 */
let preparing = false;
/** 授权途中已松手 → 授权回来后不启动录音 */
let releaseEarly = false;
/** 授权结果缓存：同一会话只问一次，避免每次按下都被 await 卡住（这是「点一下像没反应」的次因） */
let privacyOk = false;
let authOk = false;

function toast(title: string): void {
  wx.showToast({ title, icon: 'none', duration: 1500 });
}

/**
 * 隐私协议授权：麦克风属隐私接口，未同意时录音会静默失败（不报错也不出声）。
 * 老基础库没有这两个 API → 直接放行，由录音本身的错误回调兜底。
 *
 * @param silent R32：页面自绘「不同意，先手动记」出口时传 true —— 不弹自己的 toast，
 *               改由 `setFailure('privacy')` 让页面决定怎么说（chat 页仍走默认 toast）。
 */
function ensurePrivacy(silent = false): Promise<boolean> {
  return new Promise((resolve) => {
    const getSetting = (wx as any).getPrivacySetting;
    const requireAuth = (wx as any).requirePrivacyAuthorize;
    if (typeof getSetting !== 'function' || typeof requireAuth !== 'function') {
      resolve(true);
      return;
    }
    try {
      getSetting({
        success(res: any) {
          if (!res?.needAuthorization) {
            resolve(true);
            return;
          }
          requireAuth({
            success: () => resolve(true),
            fail: () => {
              setFailure('privacy');
              if (!silent) toast('需要同意隐私协议才能使用语音');
              resolve(false);
            },
          });
        },
        fail: () => resolve(true), // 查不到就按「已授权」处理，交给录音结果兜底
      });
    } catch {
      resolve(true);
    }
  });
}

/** 系统级麦克风授权态（R31 三因分流用）。老基础库没有该 API → 'unknown' */
function systemMicState(): 'authorized' | 'denied' | 'unknown' {
  const probe = (wx as any).getAppAuthorizeSetting;
  if (typeof probe !== 'function') return 'unknown';
  try {
    const r = probe();
    const v = r?.microphoneAuthorized;
    if (v === 'authorized') return 'authorized';
    if (v === 'denied') return 'denied';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 录音权限（部分机型/系统需要显式授权）
 *
 * @param silent R31：页面自绘三因分流页时传 true —— 不弹自己的 modal，
 *               改由 `setFailure('auth-denied' | 'auth-system')` 上报原因。
 */
function ensureRecordAuth(silent = false): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      wx.authorize({
        scope: 'scope.record',
        success: () => resolve(true),
        fail: () => {
          // authorize 失败不一定是真被拒（可能从未申请过）：打开设置页让用户自行开启
          wx.getSetting({
            success: (res) => {
              if (res.authSetting['scope.record'] === false) {
                // R31：区分「再按也不会弹窗了」（用户拒过）与「微信没有系统麦克风权限」
                const sys = systemMicState();
                setFailure(sys === 'denied' ? 'auth-system' : 'auth-denied');
                if (silent) {
                  resolve(false);
                  return;
                }
                wx.showModal({
                  title: '需要麦克风权限',
                  content: '语音输入需要麦克风，是否去设置开启？',
                  confirmText: '去设置',
                  success: (m) => {
                    if (m.confirm) wx.openSetting({});
                  },
                });
                resolve(false);
                return;
              }
              resolve(true); // 未申请过 → 交给录音结果兜底
            },
            fail: () => resolve(true),
          });
        },
      });
    } catch {
      resolve(true);
    }
  });
}

/** 取（并一次性绑定事件的）录音管理器 */
function ensureRecorder(): WechatMiniprogram.RecorderManager {
  if (!recorder) {
    recorder = wx.getRecorderManager();
    // ⚠️ 只绑一次：onStop/onError 重复注册会累积触发
    recorder.onStop((res) => {
      clearTick();
      clearStopWatchdog();
      if (cancelled) {
        finish(null);
        return;
      }
      const dur = Number(res?.duration || 0);
      if (dur < MIN_DURATION_MS) {
        // 低于阈值基本是「点了一下」：明确告知是按住，而不是含糊说太短
        setFailure('tooshort');
        toast('按住麦克风说话，松手识别');
        finish(null);
        return;
      }
      emit({ phase: 'recognizing', seconds: Math.floor(dur / 1000) });
      void recognize(res.tempFilePath).then((text) => finish(text));
    });
    recorder.onError(() => {
      clearTick();
      clearStopWatchdog();
      setFailure('recorder');
      toast('录音失败，请重试');
      finish(null);
    });
  }
  return recorder;
}

function clearTick(): void {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/** 收尾：唤醒等待方 + 状态归位 */
function finish(text: string | null): void {
  preparing = false;
  pressed = false;
  clearStopWatchdog();
  // 自动停（pendingAuto）的结果没有页面 await → 必须在 emit(idle) 之前广播：
  // 页面收到文本要先把自己标成「正在识别」，否则随后的 idle 会把 S3 浮层收掉。
  const broadcast = pendingAuto && !!text && !cancelled;
  pendingAuto = false;
  if (broadcast && text) {
    resultListeners.forEach((cb) => {
      try {
        cb(text);
      } catch {
        // 单个订阅者异常不能影响状态归位与其它订阅者
      }
    });
  }
  emit({ phase: 'idle', seconds: 0 });
  autoStopped = false; // 提示交给刚发出的 idle，下一轮录音重新计
  const r = pendingResolve;
  pendingResolve = null;
  if (r) r(text);
}

/**
 * stop() 后等待 onStop 的看门狗（规格 §8 修订 ③ · 不变量 4）。
 * 真机偶发 onStop 不回（尤其长录音后）：不兜底 = 浮层悬挂到天荒地老。
 * 4s 足够宽裕 —— onStop 正常 <1s；识别阶段的耗时由 request timeout 兜，不归它管。
 */
let stopWatchdog: ReturnType<typeof setTimeout> | null = null;

function armStopWatchdog(): void {
  clearStopWatchdog();
  stopWatchdog = setTimeout(() => {
    stopWatchdog = null;
    if (pendingResolve) {
      setFailure('recorder');
      toast('没收到录音结果，请再试一次');
      finish(null);
    }
  }, 4000);
}

function clearStopWatchdog(): void {
  if (stopWatchdog) {
    clearTimeout(stopWatchdog);
    stopWatchdog = null;
  }
}

/** 收尾并归位（不唤醒等待方：用于「未真正开麦」的放弃路径） */
function resetToIdle(): void {
  preparing = false;
  pressed = false;
  emit({ phase: 'idle', seconds: 0 });
}

/**
 * 隐私协议 + 录音授权（结果按会话缓存，二次按下不再 await）。
 * 首次仍会弹系统授权框：那 1s 左右用户手指大概率已松 —— 由 preparing 态兜住。
 */
async function ensureReady(silent = false): Promise<boolean> {
  if (!privacyOk) {
    if (!(await ensurePrivacy(silent))) return false;
    privacyOk = true;
  }
  if (!authOk) {
    if (!(await ensureRecordAuth(silent))) return false;
    authOk = true;
  }
  return true;
}

/** 开始录音（按住说话） */
export async function startAsr(opts?: { silentAuth?: boolean }): Promise<boolean> {
  const silentAuth = opts?.silentAuth === true;
  // preparing 也算「忙」：连点两次会开两次麦，第二次必须挡掉
  if (state.phase !== 'idle' || preparing) return false;

  lastFailure = null; // 每次新录音清零：页面读到的必须是「这一次」的原因
  autoStopped = false;
  pendingAuto = false;

  if (!getToken() || isLoggedOut()) {
    toast('请先登录');
    return false;
  }

  // 按下即同步入态：让 UI 立刻有反馈，也让 touchend 能识别「按下过但还没开麦」
  pressed = true;
  releaseEarly = false;
  preparing = true;
  emit({ phase: 'preparing', seconds: 0 });

  const ready = await ensureReady(silentAuth);
  if (!ready || !pressed || releaseEarly) {
    // 手指已离开 / 授权被拒 → 长按语义下本次作废，绝不在松手后才开麦
    if (releaseEarly) toast('按住麦克风说话，松手识别');
    resetToIdle();
    return false;
  }

  // 打断朗读：避免扬声器声音被录进去
  stopSpeak();

  cancelled = false;
  startedAt = Date.now();
  emit({ phase: 'recording', seconds: 0 });

  tickTimer = setInterval(() => {
    // 收尾保护：finish 后可能残留一次 tick（clearInterval 与已排队的回调有竞态），
    // 不拦会把 idle 覆盖回 recording，浮层文案/计时全部错乱（不变量 4）
    if (state.phase !== 'recording') {
      clearTick();
      return;
    }
    const s = Math.floor((Date.now() - startedAt) / 1000);
    emit({ phase: 'recording', seconds: s });
    if (s >= MAX_SECONDS) {
      // 到点自动停：先停 tick（否则后续每 250ms 再调一次 stop()），再标记 + 发起识别。
      // 标记的作用是让 finish 知道这次结果没有页面在等 → 要广播给订阅者。
      clearTick();
      markAutoStopped();
      void stopAsr();
    }
  }, 250);

  try {
    ensureRecorder().start({
      duration: MAX_SECONDS * 1000,
      sampleRate: 16000,
      numberOfChannels: 1,
      encodeBitRate: 48000,
      format: 'mp3',
    });
    preparing = false;
    return true;
  } catch {
    clearTick();
    resetToIdle();
    toast('录音启动失败');
    return false;
  }
}

/**
 * 松手：结束录音并识别，返回文本（null = 取消或失败，UI 不改动输入框）。
 *
 * 关键：preparing 期间松手也算一次「松开」—— 标记放弃，等授权回来不再开麦，
 * 而不是像旧实现那样留一个没人收尾的录音在跑。
 */
export function releaseAsr(): Promise<string | null> {
  return new Promise((resolve) => {
    pressed = false;
    if (state.phase === 'preparing') {
      releaseEarly = true;
      resetToIdle();
      resolve(null);
      return;
    }
    if (state.phase !== 'recording') {
      resolve(null);
      return;
    }
    pendingResolve = resolve;
    pendingAuto = false; // 页面在等返回值，结果不再广播（防双消费）
    try {
      ensureRecorder().stop();
      armStopWatchdog();
    } catch {
      clearTick();
      finish(null);
    }
  });
}

/** 到点（60s 上限）自动结束并识别：非用户松手路径，故不带 preparing 判定 */
export function stopAsr(): Promise<string | null> {
  pressed = false;
  return new Promise((resolve) => {
    if (state.phase !== 'recording') {
      resolve(null);
      return;
    }
    pendingResolve = resolve;
    pendingAuto = true; // 内部发起：结果没人等，finish 里广播给订阅者
    try {
      ensureRecorder().stop();
      armStopWatchdog();
    } catch {
      clearTick();
      finish(null);
    }
  });
}

/** 取消本次录音（B1 起手势取消 = 按住左移过阈值 / 页面卸载 / 系统打断） */
export function cancelAsr(): void {
  pressed = false;
  if (state.phase === 'preparing') {
    releaseEarly = true;
    resetToIdle();
    return;
  }
  if (state.phase !== 'recording') return;
  cancelled = true;
  try {
    ensureRecorder().stop();
    armStopWatchdog();
  } catch {
    clearTick();
    finish(null);
  }
}

/** 读取录音文件 → base64 → 调后端识别 */
function recognize(tempFilePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    wx.getFileSystemManager().readFile({
      filePath: tempFilePath,
      encoding: 'base64',
      success: (r) => {
        void postAsr(String(r.data || '')).then(resolve);
      },
      fail: () => {
        setFailure('recorder');
        toast('读取录音失败');
        resolve(null);
      },
    });
  });
}

function postAsr(audioBase64: string): Promise<string | null> {
  const baseUrl = getApiBase();
  const token = getToken();
  if (!baseUrl || !audioBase64) {
    setFailure('unconfigured');
    toast('语音识别不可用');
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    wx.request({
      url: `${baseUrl}${ASR_URL}`,
      method: 'POST',
      data: { audio: audioBase64, format: 'mp3' },
      timeout: 20000,
      header: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      success(res) {
        const body = res.data as { text?: string; message?: string } | string;
        const status = res.statusCode;
        if (status === 200 && body && typeof body === 'object' && typeof body.text === 'string') {
          if (!body.text.trim()) {
            setFailure('empty');
            toast('没听清，请再说一次');
            resolve(null);
            return;
          }
          resolve(body.text);
          return;
        }
        // 503 = 服务端未配置 / 云上服务未开通：这类不是用户能重试解决的
        if (status === 503) {
          setFailure('unconfigured');
          toast('语音识别服务未开通');
          resolve(null);
          return;
        }
        const msg = (body as { message?: string })?.message || '';
        setFailure('network');
        toast(msg || '识别失败，请重试');
        resolve(null);
      },
      fail() {
        setFailure('network');
        toast('网络异常，识别失败');
        resolve(null);
      },
    });
  });
}
