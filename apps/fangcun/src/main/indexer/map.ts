import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/**
 * L0 空间地图（spec fangcun-retrieval-context FR-1）。
 *
 * 目的：让模型每轮都知道「用户空间里有什么」。没有它，模型不会主动说
 * 「我搜一下你空间里的研报」——因为它不知道有研报。
 *
 * 硬约束：
 *   - **≤400 字**（FR-12 的预算），超了按「目录 → 最近」顺序裁剪，绝不截成半句；
 *   - 只出现相对路径与计数，**不含文件内容**（SENSITIVE 目录天然不在 files 表里）；
 *   - 空空间要说人话（B7），不能给模型一个空字符串让它瞎猜。
 */

export interface SpatialMapJson {
  roots: string[];
  dirs: Array<{ dir: string; files: number }>;
  recent: Array<{ name: string; path: string; at: string }>;
  indexedFiles: number;
  chunks: number;
  lastSyncAt: string | null;
  empty: boolean;
}

export interface SpatialMap {
  text: string;
  json: SpatialMapJson;
}

const MAX_CHARS = 400;
const MAX_DIRS = 4;
const MAX_RECENT = 5;

function shortRoot(root: string): string {
  return path.basename(root) || root;
}

function relativeDir(filePath: string, roots: string[]): string {
  for (const root of roots) {
    if (filePath === root) return '';
    if (filePath.startsWith(`${root}/`)) {
      const rel = filePath.slice(root.length + 1);
      const relDir = path.posix.dirname(rel);
      if (!relDir || relDir === '.') return ''; // 直接放在根下的文件不占目录行
      const segments = relDir.split('/');
      // 取前两层：`30-创作与产物/2026-12-11-某某` → 保留两层，便于模型知道"哪堆文件"
      return segments.slice(0, 2).join('/');
    }
  }
  return path.basename(path.dirname(filePath));
}

function humanAge(iso: string, now: Date): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const hours = (now.getTime() - t) / 3_600_000;
  if (hours < 1) return '刚刚';
  if (hours < 24) return `${Math.floor(hours)} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 个月前`;
}

export function buildSpatialMap(db: DatabaseSync, opts: { now?: Date; maxChars?: number } = {}): SpatialMap {
  const now = opts.now ?? new Date();
  const maxChars = Math.max(120, opts.maxChars ?? MAX_CHARS);
  const roots = (db.prepare('SELECT root_path FROM workspaces ORDER BY id').all() as Array<{ root_path: string }>).map(
    (r) => String(r.root_path),
  );

  const files = db
    .prepare('SELECT path, mtime FROM files ORDER BY mtime DESC')
    .all() as Array<{ path: string; mtime: number }>;

  const dirCounts = new Map<string, number>();
  for (const f of files) {
    const dir = relativeDir(String(f.path), roots);
    if (!dir) continue;
    dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
  }
  const dirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_DIRS)
    .map(([dir, count]) => ({ dir, files: count }));

  const recent = files.slice(0, MAX_RECENT).map((f) => {
    const at = new Date(Number(f.mtime)).toISOString();
    return { name: path.basename(String(f.path)), path: String(f.path), at };
  });

  const counts = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM files WHERE text_status = 'indexed') AS indexedFiles,
              (SELECT COUNT(*) FROM chunks) AS chunks,
              (SELECT finished_at FROM index_jobs WHERE status = 'ok' ORDER BY id DESC LIMIT 1) AS lastSyncAt`,
    )
    .get() as { indexedFiles: number; chunks: number; lastSyncAt: string | null } | undefined;

  const json: SpatialMapJson = {
    roots,
    dirs,
    recent,
    indexedFiles: Number(counts?.indexedFiles ?? 0),
    chunks: Number(counts?.chunks ?? 0),
    lastSyncAt: counts?.lastSyncAt ?? null,
    empty: files.length === 0,
  };

  if (json.empty) {
    return {
      json,
      text: '【空间地图】空间里还没有可检索的文件（用户可以点「空间」浏览，或在设置里指定索引目录）。',
    };
  }

  const head = `【空间地图】${roots.length > 0 ? roots.map(shortRoot).join('、') : '本地空间'}`;
  const dirLine = dirs.length > 0 ? `目录：${dirs.map((d) => `${d.dir} ${d.files}`).join(' · ')}` : '';
  const recentLine =
    recent.length > 0
      ? `最近：${recent.map((r) => `${r.name}（${humanAge(r.at, now)}）`).join(' · ')}`
      : '';
  const indexLine = `索引：已索引 ${json.indexedFiles} 篇 / ${json.chunks} 块${
    json.lastSyncAt ? ` · 最后同步 ${String(json.lastSyncAt).slice(11, 16)}` : ''
  }`;

  // 裁剪顺序：先丢"最近"的尾巴，再丢目录，最后保索引状态（索引状态决定模型是否催用户建索引）
  const parts = [head, dirLine, recentLine, indexLine].filter((s) => s.length > 0);
  let text = parts.join('\n');
  while (text.length > maxChars && parts.length > 2) {
    // 从倒数第二个（最近/目录）开始裁
    const dropable = parts.findIndex((_unused, i) => i > 0 && i < parts.length - 1);
    if (dropable < 0) break;
    parts.splice(dropable, 1);
    text = parts.join('\n');
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return { json, text };
}
