import { watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isExcludedDirName, isSensitivePath, PENDING_EXTENSIONS, TEXT_EXTENSIONS, extOf } from '../safety/paths';
import { deleteFileByPath, listFileStates, upsertWorkspace, type FileStateRow } from './db';
import { IndexQueue } from './queue';
import { indexSingleFile, walkFiles } from './scan';

/**
 * 增量索引（spec fangcun-space-index FR-7/FR-9/FR-17）。
 *
 * 真源是磁盘，fs.watch 只是**加速器**：macOS 的 recursive watch 会丢事件（限流、批量重命名、
 * 网络盘），所以每 N 分钟做一次轻量对账（只比 mtime+size），把漏掉的补上、多出来的删掉。
 *
 * 安全口径与全量扫描一致：敏感名、隐藏目录、依赖/缓存目录、非目标扩展名一律不进队列。
 * 写库只有一条串行通道（IndexQueue），避免同步 SQLite 并发写互相踩。
 */

export interface IndexWatcherOptions {
  db: DatabaseSync;
  roots: string[];
  /** 同一路径合并窗口（默认 600ms，spec FR-7） */
  debounceMs?: number;
  /** 对账间隔（默认 10 分钟，spec FR-9） */
  reconcileMs?: number;
  /** 测试用：注入 walk（默认走 scan.walkFiles） */
  listFiles?: (root: string) => Promise<Array<{ path: string; size: number; mtime: number }>>;
}

export interface IndexWatcherState {
  roots: string[];
  /** 实际挂上监听的根数量（不存在的根不挂） */
  watching: number;
  queued: number;
  processed: number;
  indexed: number;
  deleted: number;
  errors: number;
  lastEventAt: string | null;
  lastReconcileAt: string | null;
  /** 对账补上的差异数（能证明「事件丢了也能追上」） */
  reconciled: number;
}

export interface IndexWatcher {
  stop: () => void;
  flush: () => Promise<void>;
  reconcileNow: () => Promise<void>;
  state: () => IndexWatcherState;
}

const TARGET_EXTS = new Set([...TEXT_EXTENSIONS, ...PENDING_EXTENSIONS]);

/** 该路径是否值得进索引（与全量扫描同口径） */
export function isIndexablePath(root: string, abs: string): boolean {
  if (isSensitivePath(abs)) return false;
  const rel = path.relative(root, abs);
  if (rel.length === 0 || rel.startsWith('..')) return false;
  const segments = rel.split(path.sep);
  for (const seg of segments.slice(0, -1)) {
    if (seg.startsWith('.') || isExcludedDirName(seg)) return false;
  }
  const base = segments[segments.length - 1] ?? '';
  if (base.startsWith('.')) return false;
  return TARGET_EXTS.has(extOf(base));
}

function nowIso(): string {
  return new Date().toISOString();
}

export function startIndexWatcher(opts: IndexWatcherOptions): IndexWatcher {
  const { db } = opts;
  const roots = opts.roots.map((r) => path.resolve(r)).filter((r) => r.length > 0);
  const debounceMs = opts.debounceMs ?? 600;
  const reconcileMs = opts.reconcileMs ?? 10 * 60 * 1000;
  const state: IndexWatcherState = {
    roots,
    watching: 0,
    queued: 0,
    processed: 0,
    indexed: 0,
    deleted: 0,
    errors: 0,
    lastEventAt: null,
    lastReconcileAt: null,
    reconciled: 0,
  };

  const queue = new IndexQueue(
    async (filePath, kind) => {
      try {
        if (kind === 'delete') {
          if (deleteFileByPath(db, filePath)) state.deleted += 1;
          return;
        }
        // rename 事件可能是「删除」：以磁盘为准，不在的删索引
        const st = await stat(filePath).catch(() => null);
        if (!st || !st.isFile()) {
          if (deleteFileByPath(db, filePath)) state.deleted += 1;
          return;
        }
        await indexSingleFile(db, filePath);
        state.indexed += 1;
      } catch {
        // 单个文件失败（权限/被删/格式）不拖垮队列，只计数
        state.errors += 1;
      }
    },
    { debounceMs },
  );

  const watchers: FSWatcher[] = [];

  const enqueue = (root: string, abs: string): void => {
    if (!isIndexablePath(root, abs)) return;
    state.queued += 1;
    state.lastEventAt = nowIso();
    // delete 与 upsert 都先入队；handler 里 upsert 会自己 stat 失败并按 error 计
    queue.enqueue(abs, 'upsert');
  };

  for (const root of roots) {
    try {
      // 先登记 workspace（对账与 files 表都要 workspace_id）
      upsertWorkspace(db, root);
      const watcher = watch(root, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const abs = path.join(root, String(filename));
        if (!isIndexablePath(root, abs)) return;
        // 事件只告诉我们"可能变了"，真实增删以磁盘为准：交给队列里的 indexSingleFile 去 stat
        if (eventType === 'rename') {
          state.queued += 1;
          state.lastEventAt = nowIso();
          queue.enqueue(abs, 'upsert');
          return;
        }
        enqueue(root, abs);
      });
      watcher.on('error', () => {
        // 监听坏了不假装还在增量：停掉它，靠对账兜底
        state.errors += 1;
        try {
          watcher.close();
        } catch {
          /* 已关闭 */
        }
      });
      watchers.push(watcher);
    } catch {
      // 根不存在/无权限：跳过，不阻断其它根
      state.errors += 1;
    }
  }
  state.watching = watchers.length;

  const defaultList = async (root: string): Promise<Array<{ path: string; size: number; mtime: number }>> => {
    const { files } = await walkFiles(root, { maxFiles: 50_000 });
    return files.map((f) => ({ path: f.path, size: f.size, mtime: f.mtime }));
  };
  const listFiles = opts.listFiles ?? defaultList;

  const reconcileRoot = async (root: string): Promise<void> => {
    const workspaceId = upsertWorkspace(db, root);
    let disk: Array<{ path: string; size: number; mtime: number }>;
    try {
      disk = await listFiles(root);
    } catch {
      state.errors += 1;
      return;
    }
    const seen = new Map(disk.map((f) => [path.resolve(f.path), f]));
    const known: FileStateRow[] = listFileStates(db, workspaceId);

    // 磁盘有、索引没有或对不上 → 补；索引有、磁盘没有 → 删
    for (const [abs, f] of seen) {
      const row = known.find((k) => path.resolve(k.path) === abs);
      if (!row) {
        state.reconciled += 1;
        queue.enqueue(abs, 'upsert');
        continue;
      }
      if (Number(row.size) !== f.size || Math.abs(Number(row.mtime) - f.mtime) > 1000) {
        state.reconciled += 1;
        queue.enqueue(abs, 'upsert');
      }
    }
    const diskPaths = new Set([...seen.keys()]);
    for (const row of known) {
      if (!diskPaths.has(path.resolve(row.path))) {
        state.reconciled += 1;
        queue.enqueue(row.path, 'delete');
      }
    }
    state.lastReconcileAt = nowIso();
  };

  const reconcile = async (): Promise<void> => {
    for (const root of roots) await reconcileRoot(root);
  };

  // 首次对账延后 5 分钟：起窗时不和用户抢 IO；之后每 reconcileMs 一次
  const firstTimer = setTimeout(() => {
    void reconcile();
  }, Math.min(reconcileMs, 5 * 60 * 1000));
  const timer = setInterval(() => {
    void reconcile();
  }, reconcileMs);
  // Node 里 interval 会 hold 住进程；显式 unref，避免退出被拖住
  firstTimer.unref?.();
  timer.unref?.();

  return {
    stop: (): void => {
      clearTimeout(firstTimer);
      clearInterval(timer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          /* 已关闭 */
        }
      }
      queue.clear();
      state.watching = 0;
    },
    flush: () => queue.flush(),
    reconcileNow: async (): Promise<void> => {
      await reconcile();
      await queue.flush();
    },
    state: (): IndexWatcherState => ({ ...state, queued: state.queued, processed: queue.processed }),
  };
}
