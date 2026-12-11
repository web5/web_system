import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authPath, authStatus, loginAccount, logoutAccount, registerAccount } from './auth';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fangcun-auth-'));
  process.env['SCENARIO_APP_DIR'] = dir;
  logoutAccount();
});
afterEach(async () => {
  delete process.env['SCENARIO_APP_DIR'];
  logoutAccount();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('本机账号', () => {
  it('注册 → 登录态 → 退出', () => {
    expect(authStatus().loggedIn).toBe(false);
    const reg = registerAccount('geekwen', 'secret123');
    expect(reg.ok).toBe(true);
    expect(authStatus().loggedIn).toBe(true);
    expect(authStatus().username).toBe('geekwen');
    logoutAccount();
    expect(authStatus().loggedIn).toBe(false);
    expect(authStatus().hasAccount).toBe(true);
    expect(loginAccount('geekwen', 'secret123').ok).toBe(true);
  });

  it('密码错误不登录、不泄露是用户名还是密码错', () => {
    registerAccount('alice', 'secret123');
    logoutAccount();
    const bad = loginAccount('alice', 'wrong-pass');
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('用户名或密码错误');
    expect(authStatus().loggedIn).toBe(false);
  });

  it('用户名/密码校验', () => {
    expect(registerAccount('a', 'secret123').ok).toBe(false);
    expect(registerAccount('alice', '123').ok).toBe(false);
    expect(registerAccount('alice', 'secret123').ok).toBe(true);
  });

  it('已有账号时拒绝重复注册', () => {
    expect(registerAccount('alice', 'secret123').ok).toBe(true);
    expect(registerAccount('bob', 'secret123').ok).toBe(false);
  });

  it('auth.json 权限 600、不含明文密码', async () => {
    registerAccount('alice', 'secret123');
    const st = await stat(authPath());
    expect(st.mode & 0o777).toBe(0o600);
    const raw = await readFile(authPath(), 'utf-8');
    expect(raw).not.toContain('secret123');
    expect(raw).toContain('salt');
  });

  it('损坏文件视为未注册，不崩', async () => {
    await writeFile(authPath(), '{ broken', 'utf-8');
    expect(authStatus().hasAccount).toBe(false);
    expect(registerAccount('alice', 'secret123').ok).toBe(true);
  });
});
