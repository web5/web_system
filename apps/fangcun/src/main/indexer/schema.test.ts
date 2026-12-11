import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type DatabaseSync as Db } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE_SCHEMA, openIndexDb } from './db';
import { migrateIndex, SCHEMA_VERSION } from './schema';
import { searchIndex } from './search';

/**
 * schema v1 → v2 迁移（spec fangcun-space-index FR-14）。
 *
 * 钉住的四件事：
 *   ① 升级后 v2 五张表都在；
 *   ② 旧表**一行不动**（chunks 行数、搜索都还在）——迁移绝不重建 FTS；
 *   ③ 幂等：跑两次不产生重复回填；
 *   ④ 中途失败不写版本号，修好后再跑能成功。
 */

let artifactsRoot: string;

const SHA = 'a'.repeat(64);

/** 造一份 v1 库：只有基础表 + 版本号 '1' + 一条文件/块 */
function makeV1(): Db {
  const db = new DatabaseSync(':memory:');
  db.exec(BASE_SCHEMA);
  db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  db.prepare(
    'INSERT INTO workspaces(id, root_path, excludes, status, created_at) VALUES (1, ?, ?, ?, ?)',
  ).run('/tmp/wt', '[]', 'ready', new Date().toISOString());
  db.prepare(
    'INSERT INTO files(id, workspace_id, path, size, mtime, ext, sha256, sensitivity, text_status, detail, indexed_at) VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('/tmp/wt/a.md', 10, Date.now(), 'md', SHA, 'normal', 'indexed', '', new Date().toISOString());
  db.prepare(
    'INSERT INTO chunks(id, file_id, kind, ordinal, heading_path, line_start, line_end, char_start, char_end, text) VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('text', 0, '财务摘要', 1, 1, 0, 20, '净息差 1.83%');
  db.prepare('INSERT INTO chunks_fts(tokens, chunk_id) VALUES (?, ?)').run('净息 息差 净息差', 1);
  return db;
}

beforeAll(() => {
  artifactsRoot = mkdtempSync(path.join(os.tmpdir(), 'fangcun-artifacts-'));
  const bundle = path.join(artifactsRoot, '2026-12-11-测试文章-1200');
  mkdirSync(path.join(bundle, '04-article'), { recursive: true });
  writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ task: '测试文章', createdAt: '2026-12-11T12:00:00+08:00' }), 'utf-8');
  writeFileSync(path.join(bundle, '04-article', 'draft-v1.md'), '# 草稿\n', 'utf-8');
});

afterAll(() => {
  rmSync(artifactsRoot, { recursive: true, force: true });
});

describe('v1 → v2 迁移', () => {
  it('升级后五张 v2 表都在，旧表一行不动，搜索仍命中', () => {
    const db = makeV1();
    const before = (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n;

    const res = migrateIndex(db, { artifactsDir: artifactsRoot });
    expect(res.applied).toBe(true);
    expect(res.to).toBe(SCHEMA_VERSION);
    expect(res.backfilled.fileEvents).toBe(1);
    expect(res.backfilled.artifacts).toBe(1);

    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    for (const t of ['file_events', 'artifact_index', 'index_events', 'index_changes', 'score_snapshots']) {
      expect(tables).toContain(t);
    }

    // 旧数据不动 + FTS 还在
    expect((db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n).toBe(before);
    expect(searchIndex({ db, query: '净息差' }).hits.length).toBeGreaterThan(0);

    // 基线事件：sha 对上、kind=created
    const ev = db.prepare('SELECT kind, sha256_after, file_id FROM file_events').get() as {
      kind: string;
      sha256_after: string;
      file_id: number;
    };
    expect(ev.kind).toBe('created');
    expect(ev.sha256_after).toBe(SHA);
    expect(Number(ev.file_id)).toBe(1);

    // 产目索引：任务名与稿数
    const art = db.prepare('SELECT task, draft_count FROM artifact_index').get() as { task: string; draft_count: number };
    expect(art.task).toBe('测试文章');
    expect(Number(art.draft_count)).toBe(1);

    // 迁移本身留痕（18 号聪明度归因要用）
    const chg = db.prepare("SELECT kind, detail FROM index_changes WHERE kind = 'migrate'").get() as {
      kind: string;
      detail: string;
    };
    expect(chg.detail).toContain('schema');
    db.close();
  });

  it('幂等：再跑一次 applied=false，不重复回填', () => {
    const db = makeV1();
    migrateIndex(db, { artifactsDir: artifactsRoot });
    const first = (db.prepare('SELECT COUNT(*) AS n FROM file_events').get() as { n: number }).n;
    const second = migrateIndex(db, { artifactsDir: artifactsRoot });
    expect(second.applied).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM file_events').get() as { n: number }).n).toBe(first);
    db.close();
  });

  it('中途失败不写版本号；修好后重跑能成功', () => {
    const db = makeV1();
    // 造一个同名的坏表：CREATE IF NOT EXISTS 会跳过它，随后 INSERT 失败 → 事务回滚
    db.exec('CREATE TABLE index_changes (id INTEGER PRIMARY KEY, wrong TEXT)');
    expect(() => migrateIndex(db, { artifactsDir: artifactsRoot })).toThrow();
    const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
    expect(ver.value).toBe('1');
    // v2 表也不该留在库里（事务回滚）
    const leftover = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_events'")
      .all() as Array<{ name: string }>;
    expect(leftover).toHaveLength(0);

    db.exec('DROP TABLE index_changes');
    const res = migrateIndex(db, { artifactsDir: artifactsRoot });
    expect(res.applied).toBe(true);
    db.close();
  });

  it('新库直接落在 v2（openIndexDb 不再每次覆盖版本号）', () => {
    const db = openIndexDb(':memory:');
    const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
    expect(ver.value).toBe(SCHEMA_VERSION);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    expect(tables).toContain('score_snapshots');
    db.close();
  });
});
