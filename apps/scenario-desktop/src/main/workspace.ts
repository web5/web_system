import { cp, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  localePack,
  normalizeLocale,
  renderReadme,
  resolveScaffold,
  SCAFFOLD_VERSION,
  type WorkspaceLocale,
} from '@scenario/core';
import { isSensitivePath } from './safety/paths';

/**
 * 工作区初始化（主进程）—— 对应 spec `fangcun-workspace`。
 *
 * 只做三件事：校验根目录 → 按语言清单幂等落盘 → 写 manifest/scaffold。
 * 🔴 不覆盖、不删除用户文件；只创建清单内固定路径。
 * 🔴 路径安全（敏感目录/软链）在这里判一次，IPC 层再判一次（纵深）。
 */

export interface WorkspaceManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  root: string;
  spaceRoot: string;
  locale: WorkspaceLocale;
  scaffoldVersion: number;
  createdAt: string;
  /** key → 相对 spaceRoot 的路径（运行时只用 key） */
  paths: Record<string, string>;
}

export interface InitResult {
  manifest: WorkspaceManifest;
  created: string[];
  existing: string[];
  readmePath: string;
}

/**
 * 把旧客户端产物复制进新空间（只复制，不移动；已存在同名 bundle 跳过）。
 * 用于首次选工作区时把 `~/.fangcun/artifacts/*`（或迁移来的旧目录）搬进 `30-创作与产物/`。
 */
export async function migrateArtifacts(fromDir: string, toDir: string): Promise<{ copied: string[]; skipped: string[] }> {
  const copied: string[] = [];
  const skipped: string[] = [];
  let entries: string[] = [];
  try {
    entries = await readdir(fromDir);
  } catch {
    return { copied, skipped };
  }
  await mkdir(toDir, { recursive: true });
  for (const name of entries) {
    const src = path.join(fromDir, name);
    const dst = path.join(toDir, name);
    try {
      await lstat(dst);
      skipped.push(name);
      continue;
    } catch {
      // 目标不存在 → 复制
    }
    try {
      await cp(src, dst, { recursive: true, force: false, errorOnExist: false });
      copied.push(name);
    } catch {
      skipped.push(name);
    }
  }
  return { copied, skipped };
}

export function metaDir(spaceRoot: string): string {
  return path.join(spaceRoot, '.fangcun');
}

export function manifestPath(spaceRoot: string): string {
  return path.join(metaDir(spaceRoot), 'workspace.json');
}

export function scaffoldPath(spaceRoot: string): string {
  return path.join(metaDir(spaceRoot), 'scaffold.json');
}

/** 读已有 manifest（没有/损坏返回 null，不抛） */
export async function findWorkspace(root: string): Promise<WorkspaceManifest | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return null;
  }
  for (const locale of ['zh-CN', 'en-US'] as WorkspaceLocale[]) {
    const spaceRoot = path.join(realRoot, localePack(locale).spaceRoot);
    try {
      const raw = JSON.parse(await readFile(manifestPath(spaceRoot), 'utf-8')) as Partial<WorkspaceManifest>;
      if (raw && typeof raw.id === 'string' && typeof raw.spaceRoot === 'string') {
        return {
          schemaVersion: 1,
          id: raw.id,
          name: typeof raw.name === 'string' ? raw.name : path.basename(realRoot),
          root: realRoot,
          spaceRoot: raw.spaceRoot,
          locale: normalizeLocale(raw.locale),
          scaffoldVersion: typeof raw.scaffoldVersion === 'number' ? raw.scaffoldVersion : SCAFFOLD_VERSION,
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
          paths: typeof raw.paths === 'object' && raw.paths !== null ? (raw.paths as Record<string, string>) : {},
        };
      }
    } catch {
      // 继续试另一种语言的空间根
    }
  }
  return null;
}

async function assertUsableRoot(root: string): Promise<string> {
  const abs = path.resolve(root);
  if (!path.isAbsolute(abs)) throw new Error(`根目录必须是绝对路径：${root}`);

  const linkStat = await lstat(abs).catch(() => null);
  if (!linkStat) throw new Error(`目录不存在：${abs}`);
  if (linkStat.isSymbolicLink()) throw new Error(`根目录不能是符号链接：${abs}`);
  if (!linkStat.isDirectory()) throw new Error(`不是目录：${abs}`);
  if (isSensitivePath(abs)) throw new Error(`拒绝在敏感目录初始化：${abs}`);
  if (abs === path.parse(abs).root) throw new Error('不能把文件系统根目录当作工作区');

  return realpath(abs);
}

interface ScaffoldRecord {
  key: string;
  path: string;
  kind: 'dir' | 'file';
  status: 'created' | 'existing';
}

/**
 * 初始化（幂等）：
 *   已有 manifest → 复用 id/createdAt/locale/paths；只补缺失项。
 *   新空间 → 按 locale 建清单、写 manifest 与使用说明。
 */
export async function initWorkspace(input: {
  root: string;
  locale?: unknown;
  name?: string;
  now?: string;
}): Promise<InitResult> {
  const now = input.now ?? new Date().toISOString();
  const realRoot = await assertUsableRoot(input.root);

  const existing = await findWorkspace(realRoot);
  const requested = normalizeLocale(input.locale);
  // 已存在的空间保持原语言/原路径：切 UI 语言不改目录
  const locale = existing?.locale ?? requested;
  const pack = localePack(locale);

  const spaceRoot = existing?.spaceRoot ?? path.join(realRoot, pack.spaceRoot);
  const spaceStat = await lstat(spaceRoot).catch(() => null);
  if (spaceStat && !spaceStat.isDirectory()) throw new Error(`空间根不是目录：${spaceRoot}`);
  await mkdir(spaceRoot, { recursive: true });

  const entries = resolveScaffold(locale).map((entry) => ({
    ...entry,
    path: existing?.paths?.[entry.key] ?? entry.path,
  }));

  const created: string[] = [];
  const existingFiles: string[] = [];
  const records: ScaffoldRecord[] = [];

  for (const entry of entries) {
    const target = path.join(spaceRoot, entry.path);
    if (entry.kind === 'dir') {
      const st = await lstat(target).catch(() => null);
      if (st && !st.isDirectory()) throw new Error(`期望目录但已有同名文件：${target}`);
      if (st) {
        existingFiles.push(entry.path);
        records.push({ key: entry.key, path: entry.path, kind: 'dir', status: 'existing' });
      } else {
        await mkdir(target, { recursive: true });
        created.push(entry.path);
        records.push({ key: entry.key, path: entry.path, kind: 'dir', status: 'created' });
      }
      continue;
    }

    const st = await lstat(target).catch(() => null);
    if (st) {
      existingFiles.push(entry.path);
      records.push({ key: entry.key, path: entry.path, kind: 'file', status: 'existing' });
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, entry.content ?? '', 'utf-8');
    created.push(entry.path);
    records.push({ key: entry.key, path: entry.path, kind: 'file', status: 'created' });
  }

  // 根说明文件（不在 entries 里，由 renderReadme 生成；不存在才写）
  const readmePath = path.join(spaceRoot, pack.readmeName);
  const readmeExists = await stat(readmePath).catch(() => null);
  if (!readmeExists) {
    await writeFile(readmePath, renderReadme(locale, input.name ?? path.basename(realRoot)), 'utf-8');
    created.push(pack.readmeName);
  }

  const name = existing?.name ?? input.name ?? path.basename(realRoot);
  const builtNow: WorkspaceManifest = existing
    ? { ...existing, scaffoldVersion: SCAFFOLD_VERSION }
    : {
        schemaVersion: 1,
        id: `ws_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
        name,
        root: realRoot,
        spaceRoot,
        locale,
        scaffoldVersion: SCAFFOLD_VERSION,
        createdAt: now,
        paths: {},
      };

  const paths: Record<string, string> = { ...(existing?.paths ?? {}) };
  for (const entry of entries) paths[entry.key] = entry.path;
  paths['readme'] = pack.readmeName;
  const manifest: WorkspaceManifest = { ...builtNow, paths };

  await mkdir(metaDir(spaceRoot), { recursive: true });
  await writeFile(manifestPath(spaceRoot), `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  await writeFile(
    scaffoldPath(spaceRoot),
    `${JSON.stringify({ version: SCAFFOLD_VERSION, locale, generatedAt: now, entries: records, readme: pack.readmeName }, null, 2)}\n`,
    'utf-8',
  );

  return { manifest, created, existing: existingFiles, readmePath };
}
