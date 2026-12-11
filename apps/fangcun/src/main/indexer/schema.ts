import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/**
 * schema 迁移（spec fangcun-space-index FR-14）。
 *
 * 口径（15 号方案 §3.5 的硬约束）：
 *   - **只加表**：`CREATE TABLE IF NOT EXISTS`，不改旧表、**绝不重建 `chunks_fts`**（重建 = 全量重切）；
 *   - 版本号写在 `meta.schema_version`，四步走：读 → 事务建表 + 回填 → 成功才写版本 → 失败不写、下次重跑；
 *   - 幂等：同一份库跑两次结果一致，回填不产生重复行。
 *
 * 为什么不用 SQLite 的 `PRAGMA user_version`：meta 表已经是既成事实（v1 就在用），
 * 再引入第二处版本源 = 两份真相。
 */

export const SCHEMA_VERSION = '2';

export interface MigrationOptions {
  /** artifacts 根目录（回填 artifact_index 用）；测试可注入 temp 目录 */
  artifactsDir?: string;
}

/** v2 新增的五张表（只加表，零 DDL 改动旧表） */
const V2_TABLES = `
CREATE TABLE IF NOT EXISTS file_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id       INTEGER,
  path          TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL,
  seen_at       TEXT NOT NULL,
  sha256_before TEXT NOT NULL DEFAULT '',
  sha256_after  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_file_events_file ON file_events(file_id);
CREATE INDEX IF NOT EXISTS idx_file_events_seen ON file_events(seen_at);

CREATE TABLE IF NOT EXISTS artifact_index (
  bundle_id      TEXT PRIMARY KEY,
  dir            TEXT NOT NULL,
  task           TEXT NOT NULL DEFAULT '',
  draft_count    INTEGER NOT NULL DEFAULT 0,
  manifest_sha256 TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT '',
  updated_at     TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS index_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL DEFAULT '{}',
  session_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_index_events_type_at ON index_events(type, at);

CREATE TABLE IF NOT EXISTS index_changes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  at            TEXT NOT NULL,
  kind          TEXT NOT NULL,
  detail        TEXT NOT NULL DEFAULT '',
  metric_before TEXT NOT NULL DEFAULT '',
  metric_after  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_index_changes_at ON index_changes(at);

CREATE TABLE IF NOT EXISTS score_snapshots (
  date        TEXT PRIMARY KEY,
  score_model TEXT NOT NULL DEFAULT 'v1',
  score       REAL,
  scope       TEXT NOT NULL DEFAULT '',
  dims        TEXT NOT NULL DEFAULT '{}',
  samples     TEXT NOT NULL DEFAULT '{}',
  baseline    TEXT NOT NULL DEFAULT '{}',
  drivers     TEXT NOT NULL DEFAULT '[]',
  caveats     TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL
);
`;

export interface MigrationResult {
  from: string;
  to: string;
  applied: boolean;
  /** 回填条数（file_events / artifact_index），便于日志与自证 */
  backfilled: { fileEvents: number; artifacts: number };
}

function readVersion(db: DatabaseSync): string {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as
    | { value: string }
    | undefined;
  return row?.value ? String(row.value) : '';
}

const SHA_RE = /^[0-9a-f]{64}$/;

/** 以「当前 sha256」补一条基线事件（15 号 §3.5 第③步） */
function backfillFileEvents(db: DatabaseSync): number {
  const has = db.prepare('SELECT COUNT(*) AS n FROM file_events').get() as { n: number };
  if (Number(has.n) > 0) return 0; // 幂等：只回填一次，绝不重复插
  const rows = db
    .prepare('SELECT id, path, sha256, indexed_at FROM files')
    .all() as Array<{ id: number; path: string; sha256: string; indexed_at: string }>;
  const stmt = db.prepare(
    'INSERT INTO file_events(file_id, path, kind, seen_at, sha256_before, sha256_after) VALUES (?, ?, ?, ?, ?, ?)',
  );
  let n = 0;
  for (const row of rows) {
    if (!SHA_RE.test(String(row.sha256))) continue; // pending:/error:/binary: 不是内容哈希
    stmt.run(Number(row.id), String(row.path), 'created', String(row.indexed_at), '', String(row.sha256));
    n += 1;
  }
  return n;
}

interface ArtifactRow {
  bundleId: string;
  dir: string;
  task: string;
  draftCount: number;
  manifestSha256: string;
  createdAt: string;
  updatedAt: string;
}

/** 扫 artifacts 根下的产目目录（有 manifest.json 的才算），用于回填 artifact_index */
export function scanArtifacts(root: string): ArtifactRow[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const out: ArtifactRow[] = [];
  for (const name of entries) {
    const dir = path.join(root, name);
    const manifestPath = path.join(dir, 'manifest.json');
    let raw: string;
    try {
      raw = readFileSync(manifestPath, 'utf-8');
    } catch {
      continue;
    }
    let manifest: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null) manifest = parsed as Record<string, unknown>;
    } catch {
      continue; // manifest 坏了就跳过，不阻断整次迁移
    }
    let draftCount = 0;
    try {
      draftCount = readdirSync(path.join(dir, '04-article')).filter((f) => /^draft-v\d+\.md$/.test(f)).length;
    } catch {
      draftCount = 0;
    }
    const stat = (() => {
      try {
        return statSync(manifestPath);
      } catch {
        return null;
      }
    })();
    out.push({
      bundleId: name,
      dir,
      task: String(manifest['task'] ?? manifest['title'] ?? ''),
      draftCount,
      manifestSha256: createHash('sha256').update(raw).digest('hex'),
      createdAt: String(manifest['createdAt'] ?? ''),
      updatedAt: stat ? new Date(stat.mtimeMs).toISOString() : '',
    });
  }
  return out;
}

function backfillArtifacts(db: DatabaseSync, artifactsDir?: string): number {
  if (!artifactsDir) return 0;
  const rows = scanArtifacts(artifactsDir);
  if (rows.length === 0) return 0;
  const stmt = db.prepare(
    'INSERT INTO artifact_index(bundle_id, dir, task, draft_count, manifest_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bundle_id) DO NOTHING',
  );
  let n = 0;
  for (const r of rows) {
    const res = stmt.run(r.bundleId, r.dir, r.task, r.draftCount, r.manifestSha256, r.createdAt, r.updatedAt);
    if (Number(res.changes) > 0) n += 1;
  }
  return n;
}

/**
 * 迁移入口：幂等，可反复调用。
 * 事务内完成「建表 + 回填」，任一步抛错 → 回滚且**不写版本号**，下次启动重跑。
 */
export function migrateIndex(db: DatabaseSync, opts: MigrationOptions = {}): MigrationResult {
  const from = readVersion(db);
  if (from === SCHEMA_VERSION) {
    return { from, to: from, applied: false, backfilled: { fileEvents: 0, artifacts: 0 } };
  }

  let fileEvents = 0;
  let artifacts = 0;
  db.exec('BEGIN');
  try {
    db.exec(V2_TABLES);
    fileEvents = backfillFileEvents(db);
    artifacts = backfillArtifacts(db, opts.artifactsDir);
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO index_changes(at, kind, detail) VALUES (?, ?, ?)',
    ).run(now, 'migrate', `schema ${from || '(empty)'} → ${SCHEMA_VERSION} · file_events +${fileEvents} · artifacts +${artifacts}`);
    db.prepare(
      'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('schema_version', SCHEMA_VERSION);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { from, to: SCHEMA_VERSION, applied: true, backfilled: { fileEvents, artifacts } };
}
