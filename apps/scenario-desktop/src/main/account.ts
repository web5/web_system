/**
 * 账号服务（后台版）：调用 web_system auth 的 /auth/register | /auth/login。
 * Token 由渲染层之外的 SessionStore 加密保存（主进程用 Electron safeStorage）。
 * 🔴 后台不可用直接报错，不回退本机账号（用户 A4）。
 */

export interface AuthSession {
  username: string;
  userId?: string;
  accessToken: string;
  refreshToken?: string;
  savedAt: string;
}

export interface SessionStore {
  load: () => AuthSession | null;
  save: (session: AuthSession) => void;
  clear: () => void;
}

export interface AccountStatus {
  loggedIn: boolean;
  username?: string;
  /** 后台账号体系下始终可以注册新账号 */
  hasAccount: boolean;
}

export interface AccountResult {
  ok: boolean;
  username?: string;
  error?: string;
}

export interface AccountService {
  status: () => AccountStatus;
  login: (username: string, password: string) => Promise<AccountResult>;
  register: (username: string, password: string) => Promise<AccountResult>;
  logout: () => void;
}

interface Deps {
  baseUrl: string;
  store: SessionStore;
  /** 默认用 fetch；主进程传 node:http 版本以访问 gateway 6000 */
  requestJson?: (url: string, body: string) => Promise<{ status: number; text: string }>;
  timeoutMs?: number;
}

interface BackendUser {
  id?: string | number;
  username?: string;
}

interface BackendAuthResponse {
  accessToken?: string;
  refreshToken?: string;
  user?: BackendUser;
  message?: unknown;
}

function errorText(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const message = (body as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.trim()) return message;
    if (Array.isArray(message) && message.length > 0) return message.map(String).join('；');
  }
  return fallback;
}

export function createAccountService(deps: Deps): AccountService {
  const base = deps.baseUrl.replace(/\/+$/, '');
  const timeoutMs = deps.timeoutMs ?? 12_000;
  const request =
    deps.requestJson ??
    (async (url: string, body: string) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: res.status, text: await res.text().catch(() => '') };
    });

  async function call(path: string, username: string, password: string): Promise<AccountResult> {
    try {
      const res = await request(`${base}${path}`, JSON.stringify({ username: username.trim(), password }));
      const text = res.text;
      let body: BackendAuthResponse = {};
      try {
        body = text ? (JSON.parse(text) as BackendAuthResponse) : {};
      } catch {
        body = {};
      }
      if (res.status < 200 || res.status >= 300) {
        // 401 统一文案，避免暴露「用户名还是密码错」
        if (res.status === 401) return { ok: false, error: '用户名或密码错误' };
        return { ok: false, error: errorText(body, `登录失败（HTTP ${res.status}）`) };
      }
      if (!body.accessToken) return { ok: false, error: '账号服务返回缺少 accessToken' };
      const name = body.user?.username ?? username.trim();
      const session: AuthSession = {
        username: name,
        ...(body.user?.id !== undefined ? { userId: String(body.user.id) } : {}),
        accessToken: body.accessToken,
        ...(body.refreshToken ? { refreshToken: body.refreshToken } : {}),
        savedAt: new Date().toISOString(),
      };
      try {
        deps.store.save(session);
      } catch (err) {
        return { ok: false, error: `无法安全保存登录状态：${(err as Error).message}` };
      }
      return { ok: true, username: name };
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError') {
        return { ok: false, error: '账号服务超时，请稍后再试' };
      }
      return { ok: false, error: `无法连接账号服务（${base}）` };
    }
  }

  return {
    status() {
      const session = deps.store.load();
      return session
        ? { loggedIn: true, username: session.username, hasAccount: false }
        : { loggedIn: false, hasAccount: false };
    },
    login: (username, password) => call('/auth/login', username, password),
    register: (username, password) => call('/auth/register', username, password),
    logout() {
      deps.store.clear();
    },
  };
}

export interface Cipher {
  available: () => boolean;
  encrypt: (plain: string) => string;
  decrypt: (enc: string) => string;
}

/** 加密会话文件：{username,userId,enc}，enc 为 safeStorage 加密后的 base64 */
export function createEncryptedSessionStore(readText: () => string | null, writeText: (s: string) => void, cipher: Cipher): SessionStore {
  return {
    load() {
      try {
        const raw = readText();
        if (!raw) return null;
        const outer = JSON.parse(raw) as { enc?: unknown };
        if (typeof outer.enc !== 'string') return null;
        const inner = JSON.parse(cipher.decrypt(outer.enc)) as AuthSession;
        if (typeof inner.username !== 'string' || typeof inner.accessToken !== 'string') return null;
        return inner;
      } catch {
        return null;
      }
    },
    save(session) {
      if (!cipher.available()) throw new Error('当前系统不支持安全存储');
      const enc = cipher.encrypt(JSON.stringify(session));
      writeText(JSON.stringify({ username: session.username, enc }, null, 2));
    },
    clear() {
      writeText('');
    },
  };
}
