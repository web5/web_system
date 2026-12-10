import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertWritablePath } from './writeGuard';

/**
 * F5 写路径白名单的验收判据（07 §4）：越界写必须返回 path_denied。
 * 真文件系统（tmpdir）+ 真软链：这类漏洞只有真的按 realpath 走一遍才会现形。
 */

let base: string;
let allowed: string;
let outside: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'scenario-write-')));
  allowed = path.join(base, 'artifacts');
  outside = path.join(base, 'outside');
  await mkdir(allowed, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'secret.md'), 'outside\n', 'utf-8');
  // 目录软链：artifacts/link -> outside（逃逸的经典形态）
  await symlink(outside, path.join(allowed, 'link'));
  // 文件软链：artifacts/link2.md -> outside/secret.md
  await symlink(path.join(outside, 'secret.md'), path.join(allowed, 'link2.md'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('F5 写路径白名单', () => {
  it('可写目录内的新文件放行，返回真实路径', async () => {
    const target = path.join(allowed, 'note.md');
    const decision = await assertWritablePath(target, [allowed]);
    expect(decision.ok).toBe(true);
    if (decision.ok) expect(decision.path).toBe(await realpath(allowed).then((r) => path.join(r, 'note.md')));
  });

  it('可写目录内尚不存在的子目录也放行（产物按日期分目录是常态）', async () => {
    const decision = await assertWritablePath(path.join(allowed, '2026-12-10', 'a.md'), [allowed]);
    expect(decision.ok).toBe(true);
  });

  it('可写目录之外一律 path_denied', async () => {
    const decision = await assertWritablePath(path.join(outside, 'x.md'), [allowed]);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.code).toBe('path_denied');
  });

  it('敏感清单优先：即使在建白名单内也拒（.env / ~/.ssh）', async () => {
    const env = await assertWritablePath(path.join(allowed, '.env'), [allowed]);
    expect(env.ok).toBe(false);
    if (!env.ok) expect(env.code).toBe('sensitive_path');

    const ssh = await assertWritablePath('/Users/someone/.ssh/authorized_keys', ['/']);
    expect(ssh.ok).toBe(false);
    if (!ssh.ok) expect(ssh.code).toBe('sensitive_path');
  });

  it('目录软链逃逸被真实路径校验拦住', async () => {
    const decision = await assertWritablePath(path.join(allowed, 'link', 'pwn.md'), [allowed]);
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.code).toBe('path_denied');
      expect(decision.error).toContain('软链');
    }
  });

  it('目标自身是软链：不顺着链接改别的文件', async () => {
    const decision = await assertWritablePath(path.join(allowed, 'link2.md'), [allowed]);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.code).toBe('path_denied');
  });

  it('白名单目录还不存在时也能判（首次保存产物）', async () => {
    const futureRoot = path.join(base, 'not-yet');
    const decision = await assertWritablePath(path.join(futureRoot, 'a.md'), [futureRoot]);
    expect(decision.ok).toBe(true);
  });

  it('多根白名单：命中任意一个即可', async () => {
    const other = path.join(base, 'other');
    await mkdir(other, { recursive: true });
    const decision = await assertWritablePath(path.join(other, 'a.md'), [allowed, other]);
    expect(decision.ok).toBe(true);
  });

  it('相关路径前缀不算命中（artifacts2 不是 artifacts 的子目录）', async () => {
    const sibling = path.join(base, 'artifacts2');
    await mkdir(sibling, { recursive: true });
    const decision = await assertWritablePath(path.join(sibling, 'a.md'), [allowed]);
    expect(decision.ok).toBe(false);
  });
});
