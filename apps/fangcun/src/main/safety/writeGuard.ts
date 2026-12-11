import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isInsideRoots, isSensitivePath, normalizePath } from './paths';
import { grants, type GrantLevel } from './grants';

/**
 * F5 · 写路径白名单（07 §4 验收判据：越界写返回 `path_denied`，对应 AC V-3）。
 *
 * 判定顺序（任一步不过就拒，不"先写了再说"）：
 *   ① 敏感清单      —— ~/.ssh、.env、id_rsa 之类，写也不给写；
 *   ② 字面白名单    —— 归一化后的绝对路径必须落在 writeRoots（默认只有 ~/.fangcun/artifacts）；
 *   ③ 真实路径白名单 —— 把「最深的已存在祖先」realpath 一遍再拼回来，防 `artifacts/link/x.md`
 *                      这种「目录本身是软链、指到根外」的逃逸；
 *   ④ 目标本身是软链 —— 不写（避免顺着链接改到别处）。
 *
 * 返回的 path 是**真实路径**，调用方拿它落盘，避免检查的路径和写入的路径不是同一个。
 */

export type WriteDenyCode = 'path_denied' | 'sensitive_path';

export interface WriteAllowed {
  ok: true;
  path: string;
  /** 放行来源：白名单 or 显式授权（审计与 UI 要区分） */
  authorizedBy?: 'write_roots' | 'grant';
}

export interface WriteDenied {
  ok: false;
  code: WriteDenyCode;
  error: string;
  path: string;
}

export type WriteDecision = WriteAllowed | WriteDenied;

/** 把路径拆成「最深的已存在祖先（realpath 后）+ 尚未创建的后缀」 */
async function realpathOfTarget(absPath: string): Promise<string> {
  const segments: string[] = [];
  let cursor = path.dirname(absPath);
  for (;;) {
    try {
      const real = await realpath(cursor);
      return path.join(real, ...segments.reverse(), path.basename(absPath));
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return absPath; // 到根了还解析不了，退回字面路径
      segments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

export interface WriteGuardOptions {
  /** 需要的授权级别（用户保存 = edit；AI 应用改动 = ai-write） */
  level?: GrantLevel;
  /** 默认允许的空间/白名单根（用于 grants 的默认规则） */
  spaceRoots?: string[];
}

export async function assertWritablePath(
  rawPath: string,
  roots: string[],
  options: WriteGuardOptions = {},
): Promise<WriteDecision> {
  const abs = normalizePath(rawPath);

  if (isSensitivePath(abs)) {
    return {
      ok: false,
      code: 'sensitive_path',
      error: `拒绝写入：路径命中敏感清单（凭证/私钥/密钥目录）→ ${abs}`,
      path: abs,
    };
  }

  const literalRoots = roots.map((r) => normalizePath(r));
  if (!isInsideRoots(abs, literalRoots)) {
    // 显式授权（M1c）：路径不在白名单内时，看有没有覆盖它的、级别够的 grant。
    // 仍然要过 realpath 校验 —— 授权到目录时，软链逃逸不能顺着授权溜出去。
    const level = options.level ?? 'edit';
    const decision = grants().check({
      path: abs,
      level,
      allowedRoots: [...literalRoots, ...(options.spaceRoots ?? [])],
    });
    if (decision.ok && decision.grant) {
      const realGrant = await realpathOrSelf(decision.grant.path);
      const realCandidate = await realpathOfTarget(abs);
      if (realCandidate === realGrant || realCandidate.startsWith(`${realGrant}${path.sep}`)) {
        return { ok: true, path: abs, authorizedBy: 'grant' };
      }
    }
    return {
      ok: false,
      code: 'path_denied',
      error: `拒绝写入：路径不在可写目录内（允许：${literalRoots.join(' / ')}）→ ${abs}`,
      path: abs,
    };
  }

  const realRoots = await Promise.all(literalRoots.map((r) => realpathOrSelf(r)));
  const realTarget = await realpathOfTarget(abs);
  if (!isInsideRoots(realTarget, realRoots)) {
    return {
      ok: false,
      code: 'path_denied',
      error: `拒绝写入：真实路径解析后越出可写目录（疑似软链逃逸）→ ${realTarget}`,
      path: realTarget,
    };
  }

  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: 'path_denied',
        error: `拒绝写入：目标是符号链接（不顺着链接改文件）→ ${abs}`,
        path: abs,
      };
    }
  } catch {
    // 目标还不存在：正常情况（产物目录里的新文件）
  }

  return { ok: true, path: realTarget };
}
