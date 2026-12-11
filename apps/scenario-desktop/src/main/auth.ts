import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appDir } from './config';

/**
 * 本机账号（简单版）：单账号、用户名 + 密码、scrypt + salt。
 * 会话只存主进程内存，重启回到未登录；真实服务端认证后续替换。
 * 🔴 不存明文、不写日志、auth.json 权限 0600。
 */

interface StoredAccount {
  username: string;
  salt: string;
  hash: string;
  createdAt: string;
}

export interface AuthStatus {
  loggedIn: boolean;
  username?: string;
  hasAccount: boolean;
}

let currentUser: string | null = null;

export function authPath(): string {
  return path.join(appDir(), 'auth.json');
}

function readAccount(): StoredAccount | null {
  try {
    const raw = JSON.parse(readFileSync(authPath(), 'utf-8')) as Partial<StoredAccount>;
    if (typeof raw.username !== 'string' || typeof raw.salt !== 'string' || typeof raw.hash !== 'string') return null;
    return {
      username: raw.username,
      salt: raw.salt,
      hash: raw.hash,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString('hex');
}

function validate(username: string, password: string): string | null {
  const u = username.trim();
  if (u.length < 2 || u.length > 32) return '用户名需 2–32 个字符';
  if (!/^[\w\u4e00-\u9fa5.-]+$/.test(u)) return '用户名只能包含字母、数字、下划线、点、短横线或中文';
  if (password.length < 6) return '密码至少 6 位';
  if (password.length > 200) return '密码过长';
  return null;
}

export function authStatus(): AuthStatus {
  const account = readAccount();
  const loggedIn = Boolean(account && currentUser && account.username === currentUser);
  return {
    loggedIn,
    ...(loggedIn && currentUser ? { username: currentUser } : {}),
    hasAccount: Boolean(account),
  };
}

export function registerAccount(username: string, password: string): { ok: boolean; username?: string; error?: string } {
  const existing = readAccount();
  if (existing) return { ok: false, error: '本机已有账号，请直接登录（忘记密码可删除 ~/.fangcun/auth.json 重置）' };
  const invalid = validate(username, password);
  if (invalid) return { ok: false, error: invalid };
  const u = username.trim();
  const salt = randomBytes(16).toString('hex');
  const account: StoredAccount = {
    username: u,
    salt,
    hash: hashPassword(password, salt),
    createdAt: new Date().toISOString(),
  };
  mkdirSync(path.dirname(authPath()), { recursive: true });
  const tmp = `${authPath()}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(account, null, 2), { encoding: 'utf-8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, authPath());
  currentUser = u;
  return { ok: true, username: u };
}

export function loginAccount(username: string, password: string): { ok: boolean; username?: string; error?: string } {
  const account = readAccount();
  if (!account) return { ok: false, error: '本机还没有账号，请先注册' };
  if (account.username !== username.trim()) return { ok: false, error: '用户名或密码错误' };
  const expected = Buffer.from(account.hash, 'hex');
  const actual = Buffer.from(hashPassword(password, account.salt), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, error: '用户名或密码错误' };
  }
  currentUser = account.username;
  return { ok: true, username: account.username };
}

export function logoutAccount(): void {
  currentUser = null;
}

export function authFileExists(): boolean {
  return existsSync(authPath());
}
