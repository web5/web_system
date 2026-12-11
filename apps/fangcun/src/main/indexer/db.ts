import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { artifactsDir, indexPath } from '../config';
import { migrateIndex } from './schema';

/**
 * 本地索引库（node:sqlite / FTS5）。
 *
 * 🔴 为什么不是 better-sqlite3：仓库 `.npmrc` 的 `ignore-dep-scripts=true` 会跳过原生构建，
 *    而 Electron 45（Node 24 / ABI 150）与系统 Node 的 ABI 不同，装上的 .node 还得 electron-rebuild。
 *    Electron 45 内置的 Node 24.22 自带 `node:sqlite`（SQLite 3.53.4，含 FTS5 + bm25），
 *    零原生依赖、零构建脚本 —— 实测 `CREATE VIRTUAL TABLE … USING fts5` 与 bm25 排序均可用。
 *
 * 表结构对应 05 §7 的 V1 子集：workspaces / files / chunks / chunks_fts / index_jobs。
 * 与文档的两处有意差异（都是为了引用能定位）：
 *   - chunks 增列 line_start / line_end（md/txt 没有页码，"第几行"才是可回读的坐标）；
 *   - chunks 增列 heading_path（标题路径，检索解释里直接当「哪一节」用）。
 */

/** 基础表（v1 形态）：新库先建它，再交给 migrateIndex 逐版升级 */
export const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  root_path  TEXT NOT NULL UNIQUE,
  excludes   TEXT NOT NULL DEFAULT '[]',
  status     TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path         TEXT NOT NULL UNIQUE,
  size         INTEGER NOT NULL,
  mtime        INTEGER NOT NULL,
  ext          TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  sensitivity  TEXT NOT NULL DEFAULT 'normal',
  text_status  TEXT NOT NULL DEFAULT 'indexed',
  detail       TEXT NOT NULL DEFAULT '',
  indexed_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_workspace ON files(workspace_id);
CREATE INDEX IF NOT EXISTS idx_files_status ON files(text_status);

CREATE TABLE IF NOT EXISTS chunks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id      INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  ordinal      INTEGER NOT NULL,
  heading_path TEXT NOT NULL DEFAULT '',
  page         INTEGER,
  line_start   INTEGER NOT NULL,
  line_end     INTEGER NOT NULL,
  char_start   INTEGER NOT NULL,
  char_end     INTEGER NOT NULL,
  text         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);

-- 内容倒排：tokens 列存「CJK bigram + 拉丁词」的切分结果（见 @fangcun/core 的 searchTokens）
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(tokens, chunk_id UNINDEXED, tokenize = 'unicode61');

-- 长期记忆（D-M01：与索引同库不同表；D-M03：text + SPO 双存）
CREATE TABLE IF NOT EXISTS memories (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'fact',
  text        TEXT NOT NULL,
  subject     TEXT NOT NULL DEFAULT '',
  predicate   TEXT NOT NULL DEFAULT '',
  object      TEXT NOT NULL DEFAULT '',
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  confidence  TEXT NOT NULL DEFAULT 'medium',
  source      TEXT NOT NULL DEFAULT 'chat',
  status      TEXT NOT NULL DEFAULT 'pending',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at);

CREATE TABLE IF NOT EXISTS index_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT NOT NULL,
  root_path   TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL,
  progress    REAL NOT NULL DEFAULT 0,
  detail      TEXT NOT NULL DEFAULT '',
  started_at  TEXT NOT NULL,
  finished_at TEXT
);
`;

export type TextStatus = 'indexed' | 'unsupported' | 'too_large' | 'binary' | 'empty' | 'error' | 'missing';

export interface FileRow {
  id: number;
  workspace_id: number;
  path: string;
  size: number;
  mtime: number;
  ext: string;
  sha256: string;
  text_status: string;
  detail: string;
}

export interface ChunkRow {
  id: number;
  file_id: number;
  kind: string;
  ordinal: number;
  heading_path: string;
  line_start: number;
  line_end: number;
  char_start: number;
  char_end: number;
  text: string;
}

/** 表里有没有某列（PRAGMA table_info） */
function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => String(r.name) === column);
}

/** 幂等补列：老库升级不重建表（schema v1 → 后续迁移都靠它打底） */
export function ensureColumn(db: DatabaseSync, table: string, column: string, decl: string): void {
  if (hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/** 最近一次迁移失败的原因（null = 正常）；起窗时不阻断，下次 open 自动重试 */
let lastMigrationError: string | null = null;

export function getLastMigrationError(): string | null {
  return lastMigrationError;
}

export function openIndexDb(dbPath: string = indexPath()): DatabaseSync {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  // 增量索引（watcher）与 IPC 各持一条连接：给写锁一个等待窗口，别直接抛 SQLITE_BUSY
  db.exec('PRAGMA busy_timeout = 3000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(BASE_SCHEMA);
  // M1：老库已有 files 表（没有 detail 列）—— ALTER 幂等补列，避免"抽不出原因"只能写日志
  ensureColumn(db, 'files', 'detail', "TEXT NOT NULL DEFAULT ''");
  // 🔴 版本号由迁移器写，**不再每次 open 无条件覆盖**（旧实现会让迁移永远认为已是最新）
  try {
    migrateIndex(db, { artifactsDir: dbPath === ':memory:' ? undefined : artifactsDir() });
    lastMigrationError = null;
  } catch (err) {
    // 迁移失败（库被锁/磁盘满）：本次跳过，保留 v1 表继续可用；下次 open 重跑
    lastMigrationError = (err as Error).message;
  }
  return db;
}

/** 事务包装：索引是「要么这个文件全进，要么一行不留」，不能留半截块 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function asRows<T>(rows: Array<Record<string, unknown>>): T[] {
  return rows as unknown as T[];
}

export function upsertWorkspace(db: DatabaseSync, rootPath: string): number {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT id FROM workspaces WHERE root_path = ?').get(rootPath) as
    | { id: number }
    | undefined;
  if (existing) return Number(existing.id);
  const res = db
    .prepare('INSERT INTO workspaces(root_path, excludes, status, created_at) VALUES (?, ?, ?, ?)')
    .run(rootPath, '[]', 'ready', now);
  return Number(res.lastInsertRowid);
}

export function findFile(db: DatabaseSync, filePath: string): FileRow | null {
  const row = db
    .prepare(
      'SELECT id, workspace_id, path, size, mtime, ext, sha256, text_status, detail FROM files WHERE path = ?',
    )
    .get(filePath);
  return row ? (asRows<FileRow>([row])[0] ?? null) : null;
}

/** 删掉一个文件的所有块（FTS 表不参与外键级联，必须先手动删） */
export function deleteFileChunks(db: DatabaseSync, fileId: number): void {
  db.prepare('DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE file_id = ?)').run(fileId);
  db.prepare('DELETE FROM chunks WHERE file_id = ?').run(fileId);
}

/** 按路径删掉一个文件的索引（删块 + 删行）；磁盘文件不动 */
export function deleteFileByPath(db: DatabaseSync, filePath: string): boolean {
  const row = findFile(db, filePath);
  if (!row) return false;
  deleteFileChunks(db, row.id);
  db.prepare('DELETE FROM files WHERE id = ?').run(row.id);
  return true;
}

export interface FileStateRow {
  path: string;
  size: number;
  mtime: number;
}

/** 对账用：某个 workspace 下所有已索引文件的 size/mtime（不读 sha，速度快） */
export function listFileStates(db: DatabaseSync, workspaceId: number): FileStateRow[] {
  const rows = db
    .prepare('SELECT path, size, mtime FROM files WHERE workspace_id = ?')
    .all(workspaceId) as unknown as FileStateRow[];
  return rows.map((r) => ({ path: String(r.path), size: Number(r.size), mtime: Number(r.mtime) }));
}

export interface UpsertFileInput {
  workspaceId: number;
  path: string;
  size: number;
  mtime: number;
  ext: string;
  sha256: string;
  textStatus: TextStatus;
  /** 抽不出/失败的原因（人话），成功时为空 */
  detail?: string;
  indexedAt: string;
}

/** 写入/更新文件元数据，返回 file_id */
export function upsertFile(db: DatabaseSync, input: UpsertFileInput): number {
  const existing = findFile(db, input.path);
  if (existing) {
    db.prepare(
      'UPDATE files SET workspace_id = ?, size = ?, mtime = ?, ext = ?, sha256 = ?, text_status = ?, detail = ?, indexed_at = ? WHERE id = ?',
    ).run(
      input.workspaceId,
      input.size,
      input.mtime,
      input.ext,
      input.sha256,
      input.textStatus,
      (input.detail ?? '').slice(0, 300),
      input.indexedAt,
      existing.id,
    );
    return existing.id;
  }
  const res = db
    .prepare(
      'INSERT INTO files(workspace_id, path, size, mtime, ext, sha256, sensitivity, text_status, detail, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      input.workspaceId,
      input.path,
      input.size,
      input.mtime,
      input.ext,
      input.sha256,
      'normal',
      input.textStatus,
      (input.detail ?? '').slice(0, 300),
      input.indexedAt,
    );
  return Number(res.lastInsertRowid);
}

export interface ChunkInput {
  kind: string;
  ordinal: number;
  headingPath: string;
  lineStart: number;
  lineEnd: number;
  charStart: number;
  charEnd: number;
  text: string;
  /** pdf 页码（其它格式为空） */
  page?: number | null;
  /** 已切分好的 token 串（含标题路径加权） */
  tokens: string;
}

export function insertChunks(db: DatabaseSync, fileId: number, chunks: ChunkInput[]): void {
  const stmt = db.prepare(
    'INSERT INTO chunks(file_id, kind, ordinal, heading_path, page, line_start, line_end, char_start, char_end, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const fts = db.prepare('INSERT INTO chunks_fts(tokens, chunk_id) VALUES (?, ?)');
  for (const c of chunks) {
    const res = stmt.run(
      fileId,
      c.kind,
      c.ordinal,
      c.headingPath,
      c.page ?? null,
      c.lineStart,
      c.lineEnd,
      c.charStart,
      c.charEnd,
      c.text,
    );
    fts.run(c.tokens, Number(res.lastInsertRowid));
  }
}

export interface IndexStats {
  workspaces: number;
  files: number;
  indexedFiles: number;
  chunks: number;
  lastJob: { status: string; root: string; finishedAt: string | null } | null;
}

export function indexStats(db: DatabaseSync): IndexStats {
  const count = (sql: string): number => {
    const row = db.prepare(sql).get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  };
  const job = db
    .prepare('SELECT status, root_path, finished_at FROM index_jobs ORDER BY id DESC LIMIT 1')
    .get() as { status: string; root_path: string; finished_at: string | null } | undefined;
  return {
    workspaces: count('SELECT COUNT(*) AS n FROM workspaces'),
    files: count('SELECT COUNT(*) AS n FROM files'),
    indexedFiles: count("SELECT COUNT(*) AS n FROM files WHERE text_status = 'indexed'"),
    chunks: count('SELECT COUNT(*) AS n FROM chunks'),
    lastJob: job ? { status: job.status, root: job.root_path, finishedAt: job.finished_at } : null,
  };
}

/** 一次扫描的作业记录：起跑/收尾各写一行，失败的扫描也能在 status 里看见 */
export function startJob(db: DatabaseSync, type: string, rootPath: string): number {
  const res = db
    .prepare('INSERT INTO index_jobs(type, root_path, status, progress, started_at) VALUES (?, ?, ?, ?, ?)')
    .run(type, rootPath, 'running', 0, new Date().toISOString());
  return Number(res.lastInsertRowid);
}

export function finishJob(db: DatabaseSync, id: number, status: string, detail: string, progress = 1): void {
  db.prepare('UPDATE index_jobs SET status = ?, detail = ?, progress = ?, finished_at = ? WHERE id = ?').run(
    status,
    detail.slice(0, 1000),
    progress,
    new Date().toISOString(),
    id,
  );
}
