import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { appDir } from '../config';

/**
 * 修改授权（spec fangcun-edit-authorization）。
 *
 * 为什么单独一个 JSON 而不是进索引库：授权是安全配置，要**人可读、可 diff、可备份**，
 * 不该随索引库迁移/重建而丢失。
 *
 * 口径：
 *   - 三级：preview（默认，所有文件可读）· edit（手动编辑）· ai-write（允许 AI 应用改动）；
 *   - 三范围：file / dir（含子树）/ space；
 *   - 三时长：session（只在本次运行有效，**不落盘**）· today（本地日结束）· always；
 *   - 匹配按**路径段**比较（`/a/bc` 不得命中 `/a/b`），最长匹配优先；
 *   - 文件损坏 / 非法 JSON → **按最严默认**（只给 preview），不放开；
 *   - 授权只针对具体路径，且必须显式、可撤销、进审计；它不是"再开一个白名单目录"。
 */

export type GrantLevel = 'edit' | 'ai-write';
export type GrantScope = 'file' | 'dir' | 'space';
export type GrantDuration = 'session' | 'today' | 'always';

export interface Grant {
  id: string;
  scope: GrantScope;
  path: string;
  level: GrantLevel;
  /** null = 永不过期（always / session） */
  expiresAt: string | null;
  duration: GrantDuration;
  createdAt: string;
  source: string;
}

export interface GrantDecision {
  ok: boolean;
  /** 命中的授权（null = 用的是默认规则） */
  grant: Grant | null;
  /** 为什么放行/拒绝（给 UI 与审计看） */
  reason: string;
}

const LEVEL_RANK: Record<GrantLevel | 'preview', number> = { preview: 0, edit: 1, 'ai-write': 2 };

export function grantsPath(): string {
  return path.join(appDir(), 'grants.json');
}

/** 本地日结束时刻（today 的过期点） */
export function endOfLocalDay(now: Date): string {
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return end.toISOString();
}

function newId(now: Date): string {
  return `g_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function isExpired(grant: Grant, now: Date): boolean {
  if (!grant.expiresAt) return false;
  const t = Date.parse(grant.expiresAt);
  return Number.isFinite(t) && t <= now.getTime();
}

/** 按路径段做前缀匹配（`/a/b` 命中 `/a/b/c`，不命中 `/a/bc`） */
export function coversPath(grantPath: string, target: string): boolean {
  const base = grantPath.replace(/\/+$/, '');
  if (base.length === 0) return false;
  return target === base || target.startsWith(`${base}/`);
}

function rankOf(level: GrantLevel): number {
  return LEVEL_RANK[level];
}

export class GrantsStore {
  private readonly file: string;
  /** session 级授权只在内存里（关掉即失效） */
  private session: Grant[] = [];

  constructor(file: string = grantsPath()) {
    this.file = file;
  }

  /** 读盘 + 丢弃过期；坏文件退化成空（最严默认由 check 负责） */
  list(now = new Date()): Grant[] {
    const disk = this.readDisk();
    const all = [...disk, ...this.session].filter((g) => !isExpired(g, now));
    this.session = this.session.filter((g) => !isExpired(g, now));
    return all.sort((a, b) => b.path.length - a.path.length);
  }

  /**
   * 判定：先看授权（最长匹配），再落默认规则。
   * 默认：空间内可 edit + ai-write（保持既有行为）；空间外只有 preview。
   */
  check(input: {
    path: string;
    level: GrantLevel;
    /** 默认允许的根（空间 + artifact 白名单）；落在其中的 edit/ai-write 不需要额外授权 */
    allowedRoots?: string[];
    now?: Date;
  }): GrantDecision {
    const now = input.now ?? new Date();
    const target = this.normalize(input.path);
    const grants = this.list(now);

    for (const grant of grants) {
      if (grant.scope === 'file' ? target !== this.normalize(grant.path) : !coversPath(this.normalize(grant.path), target)) {
        continue;
      }
      if (rankOf(grant.level) >= rankOf(input.level)) {
        return { ok: true, grant, reason: `授权命中（${grant.scope}/${grant.level}）` };
      }
      // 命中但级别不够：edit 授权不能放行 ai-write
      return { ok: false, grant, reason: `已有授权级别不足（${grant.level} < ${input.level}）` };
    }

    for (const root of input.allowedRoots ?? []) {
      const normalizedRoot = this.normalize(root);
      if (coversPath(normalizedRoot, target)) {
        return { ok: true, grant: null, reason: '空间/产物目录内默认允许' };
      }
    }
    return { ok: false, grant: null, reason: '空间外文件默认只读（需显式授权）' };
  }

  grant(input: {
    path: string;
    level: GrantLevel;
    scope: GrantScope;
    duration: GrantDuration;
    source?: string;
    now?: Date;
  }): Grant {
    const now = input.now ?? new Date();
    const absolute = this.normalize(input.path);
    const expiresAt =
      input.duration === 'always' || input.duration === 'session'
        ? null
        : endOfLocalDay(now);
    const grant: Grant = {
      id: newId(now),
      scope: input.scope,
      // space 范围记空间根；dir/file 记目标路径
      path: absolute,
      level: input.level,
      expiresAt,
      duration: input.duration,
      createdAt: now.toISOString(),
      source: input.source ?? 'ui',
    };
    if (input.duration === 'session') {
      this.session.push(grant);
    } else {
      const disk = this.readDisk();
      this.writeDisk([...disk, grant]);
    }
    return grant;
  }

  /** 撤销即时生效（session 与磁盘都删） */
  revoke(id: string): boolean {
    const before = this.session.length;
    this.session = this.session.filter((g) => g.id !== id);
    const disk = this.readDisk();
    const next = disk.filter((g) => g.id !== id);
    const removedFromDisk = next.length !== disk.length;
    if (removedFromDisk) this.writeDisk(next);
    return removedFromDisk || this.session.length !== before;
  }

  /** 只读判定（UI 用）：空间外文件默认 false */
  canEdit(filePath: string, allowedRoots: string[] = [], now = new Date()): boolean {
    return this.check({ path: filePath, level: 'edit', allowedRoots, now }).ok;
  }

  private normalize(p: string): string {
    const resolved = path.resolve(p);
    try {
      return realpathSync(resolved);
    } catch {
      // 目标还不存在（比如要新授权一个未创建的文件）：把「最深的已存在祖先」realpath 后拼回来，
      // 否则 macOS 的 /var → /private/var 软链会让同一路径出现两种字面值，白名单永远匹配不上。
      const segments: string[] = [];
      let cursor = path.dirname(resolved);
      for (;;) {
        try {
          const real = realpathSync(cursor);
          return path.join(real, ...segments.reverse(), path.basename(resolved));
        } catch {
          const parent = path.dirname(cursor);
          if (parent === cursor) return resolved;
          segments.push(path.basename(cursor));
          cursor = parent;
        }
      }
    }
  }

  private readDisk(): Grant[] {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf-8')) as unknown;
      if (typeof raw !== 'object' || raw === null) return [];
      const items = Array.isArray((raw as { grants?: unknown }).grants) ? (raw as { grants: unknown[] }).grants : [];
      const out: Grant[] = [];
      for (const item of items) {
        if (typeof item !== 'object' || item === null) continue;
        const o = item as Record<string, unknown>;
        const level = o['level'] === 'ai-write' ? 'ai-write' : 'edit';
        const scopeRaw = String(o['scope'] ?? 'file');
        const scope: GrantScope = scopeRaw === 'dir' || scopeRaw === 'space' ? scopeRaw : 'file';
        const durationRaw = String(o['duration'] ?? 'today');
        const duration: GrantDuration =
          durationRaw === 'always' || durationRaw === 'session' ? durationRaw : 'today';
        const p = typeof o['path'] === 'string' ? o['path'] : '';
        if (!p) continue;
        out.push({
          id: typeof o['id'] === 'string' ? o['id'] : newId(new Date()),
          scope,
          path: p,
          level,
          expiresAt: typeof o['expiresAt'] === 'string' ? o['expiresAt'] : null,
          duration,
          createdAt: typeof o['createdAt'] === 'string' ? o['createdAt'] : new Date().toISOString(),
          source: typeof o['source'] === 'string' ? o['source'] : 'ui',
        });
      }
      return out;
    } catch {
      // 坏文件 / 不存在 → 空；最严默认在 check 里兜底
      return [];
    }
  }

  private writeDisk(grants: Grant[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, grants }, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** 进程级单例（IPC 与工具共享） */
let singleton: GrantsStore | null = null;

export function grants(): GrantsStore {
  if (!singleton) singleton = new GrantsStore();
  return singleton;
}

/** 测试用：重置单例 */
export function resetGrantsForTest(): void {
  singleton = null;
}
