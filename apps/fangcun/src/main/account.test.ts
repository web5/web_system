import { describe, expect, it } from 'vitest';
import {
  createAccountService,
  createEncryptedSessionStore,
  type AuthSession,
  type Cipher,
  type SessionStore,
} from './account';

function memoryStore(): SessionStore & { session: AuthSession | null } {
  const box = {
    session: null as AuthSession | null,
    load: () => box.session,
    save: (s: AuthSession) => {
      box.session = s;
    },
    clear: () => {
      box.session = null;
    },
  };
  return box;
}

const okRequest = (body: unknown) => async () => ({ status: 200, text: JSON.stringify(body) });

describe('后台账号服务', () => {
  it('登录成功 → 保存 token → 状态为已登录', async () => {
    const store = memoryStore();
    const svc = createAccountService({
      baseUrl: 'http://test/api',
      store,
      requestJson: okRequest({ accessToken: 'at', refreshToken: 'rt', user: { id: 7, username: 'alice' } }) as never,
    });
    const res = await svc.login('alice', 'secret123');
    expect(res.ok).toBe(true);
    expect(store.session?.accessToken).toBe('at');
    expect(svc.status()).toEqual({ loggedIn: true, username: 'alice', hasAccount: false });
    svc.logout();
    expect(svc.status().loggedIn).toBe(false);
  });

  it('401 → 用户名或密码错误', async () => {
    const svc = createAccountService({
      baseUrl: 'http://test/api',
      store: memoryStore(),
      requestJson: async () => ({ status: 401, text: JSON.stringify({ message: 'bad' }) }),
    });
    const res = await svc.login('alice', 'wrong');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('用户名或密码错误');
  });

  it('注册成功', async () => {
    const svc = createAccountService({
      baseUrl: 'http://test/api',
      store: memoryStore(),
      requestJson: okRequest({ accessToken: 'at', user: { username: 'bob' } }),
    });
    expect((await svc.register('bob', 'secret123')).ok).toBe(true);
  });

  it('网络失败 → 明确报错，不静默成功', async () => {
    const svc = createAccountService({
      baseUrl: 'http://test/api',
      store: memoryStore(),
      requestJson: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const res = await svc.login('alice', 'secret123');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('无法连接账号服务');
  });

  it('加密会话文件可回读', () => {
    let file = '';
    const cipher: Cipher = {
      available: () => true,
      encrypt: (p) => Buffer.from(p, 'utf-8').toString('base64'),
      decrypt: (e) => Buffer.from(e, 'base64').toString('utf-8'),
    };
    const store = createEncryptedSessionStore(() => file || null, (s) => (file = s), cipher);
    const session: AuthSession = { username: 'alice', accessToken: 'at', savedAt: 'now' };
    store.save(session);
    expect(store.load()).toEqual(session);
    store.clear();
    expect(store.load()).toBeNull();
  });
});
