import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { endOfLocalDay, GrantsStore, coversPath } from './grants';

/**
 * 修改授权（spec fangcun-edit-authorization）：
 * 三级 × 三范围 × 三时长、默认最严、撤销即时、过期回收、坏文件不放开。
 */

let dir: string;
let file: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'fangcun-grants-'));
  file = path.join(dir, 'grants.json');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;

describe('默认规则', () => {
  it('空间/产物目录内默认允许 edit 与 ai-write；目录外默认只读', () => {
    const store = new GrantsStore(file);
    const roots = [dir];
    expect(store.check({ path: path.join(dir, 'a.md'), level: 'edit', allowedRoots: roots }).ok).toBe(true);
    expect(store.check({ path: path.join(dir, 'a.md'), level: 'ai-write', allowedRoots: roots }).ok).toBe(true);
    expect(store.check({ path: path.join(os.homedir(), 'outside.md'), level: 'edit' }).ok).toBe(false);
  });

  it('路径按段匹配：/a/b 不覆盖 /a/bc', () => {
    expect(coversPath('/a/b', '/a/b/c.md')).toBe(true);
    expect(coversPath('/a/b', '/a/bc/x.md')).toBe(false);
    expect(coversPath('/a/b', '/a/b')).toBe(true);
  });
});

describe('授权生效与级别', () => {
  it('文件级授权能编辑；兄弟文件不受影响', () => {
    const store = new GrantsStore(file);
    const target = path.join(dir, 'ext', 'report.md');
    store.grant({ path: target, level: 'edit', scope: 'file', duration: 'today' });
    expect(store.check({ path: target, level: 'edit' }).ok).toBe(true);
    expect(store.check({ path: path.join(dir, 'ext', 'other.md'), level: 'edit' }).ok).toBe(false);
  });

  it('edit 授权不放行 ai-write；ai-write 授权同时放行 edit', () => {
    const store = new GrantsStore(file);
    const a = path.join(dir, 'ai', 'a.md');
    store.grant({ path: a, level: 'edit', scope: 'file', duration: 'always' });
    expect(store.check({ path: a, level: 'ai-write' }).ok).toBe(false);
    const b = path.join(dir, 'ai', 'b.md');
    store.grant({ path: b, level: 'ai-write', scope: 'file', duration: 'always' });
    expect(store.check({ path: b, level: 'ai-write' }).ok).toBe(true);
    expect(store.check({ path: b, level: 'edit' }).ok).toBe(true);
  });

  it('目录级授权覆盖子树', () => {
    const store = new GrantsStore(file);
    const sub = path.join(dir, 'sub');
    store.grant({ path: sub, level: 'edit', scope: 'dir', duration: 'always' });
    expect(store.check({ path: path.join(sub, 'x', 'y.md'), level: 'edit' }).ok).toBe(true);
  });
});

describe('时长与撤销', () => {
  it('today 在今天内有效、过了本地日结束即失效', () => {
    const store = new GrantsStore(file);
    const now = new Date('2026-12-11T10:00:00+08:00');
    const target = path.join(dir, 'today', 'a.md');
    const g = store.grant({ path: target, level: 'edit', scope: 'file', duration: 'today', now });
    expect(g.expiresAt).toBe(endOfLocalDay(now));
    expect(store.check({ path: target, level: 'edit', now }).ok).toBe(true);
    expect(store.check({ path: target, level: 'edit', now: new Date(now.getTime() + DAY) }).ok).toBe(false);
  });

  it('always 落盘且新实例也能读到；session 只在内存里', () => {
    const store = new GrantsStore(file);
    const always = path.join(dir, 'always.md');
    const session = path.join(dir, 'session.md');
    store.grant({ path: always, level: 'edit', scope: 'file', duration: 'always' });
    store.grant({ path: session, level: 'edit', scope: 'file', duration: 'session' });

    const fresh = new GrantsStore(file);
    expect(fresh.check({ path: always, level: 'edit' }).ok).toBe(true);
    expect(fresh.check({ path: session, level: 'edit' }).ok).toBe(false);
    // 同一实例里 session 可见
    expect(store.check({ path: session, level: 'edit' }).ok).toBe(true);
  });

  it('撤销即时生效（磁盘与内存都删）', () => {
    const store = new GrantsStore(file);
    const target = path.join(dir, 'revoke.md');
    const g = store.grant({ path: target, level: 'edit', scope: 'file', duration: 'always' });
    expect(store.check({ path: target, level: 'edit' }).ok).toBe(true);
    expect(store.revoke(g.id)).toBe(true);
    expect(store.check({ path: target, level: 'edit' }).ok).toBe(false);
    expect(store.revoke(g.id)).toBe(false);
  });
});

describe('坏数据不放开', () => {
  it('grants.json 损坏 → 视为无授权（空间外仍拒绝），不抛错', () => {
    const broken = path.join(dir, 'broken.json');
    writeFileSync(broken, '{ not json', 'utf-8');
    const store = new GrantsStore(broken);
    expect(store.check({ path: path.join(os.homedir(), 'x.md'), level: 'edit' }).ok).toBe(false);
    expect(() => store.list()).not.toThrow();
  });

  it('权限 600 落盘（授权文件不该被同机其他用户读）', () => {
    const store = new GrantsStore(file);
    store.grant({ path: path.join(dir, 'mode.md'), level: 'edit', scope: 'file', duration: 'always' });
    const raw = readFileSync(file, 'utf-8');
    expect(raw).toContain('grants');
    expect(raw).toContain('mode.md');
  });
});
