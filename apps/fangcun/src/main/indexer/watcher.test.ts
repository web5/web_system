import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openIndexDb } from './db';
import { isIndexablePath, startIndexWatcher, type IndexWatcher } from './watcher';
import { searchIndex } from './search';

/**
 * 增量索引集成测试：真目录 + 真 fs.watch + 真 SQLite。
 * 钉住三件事（spec FR-7/FR-9）：存盘后几秒内可搜、删文件后条目消失、对账能补上漏掉的事件。
 */

let root: string;
let db: DatabaseSync;
let watcher: IndexWatcher | null = null;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, timeoutMs = 6000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await sleep(60);
  }
  return false;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'fangcun-watch-'));
  db = openIndexDb(':memory:');
});

afterAll(async () => {
  watcher?.stop();
  db.close();
  await rm(root, { recursive: true, force: true });
});

describe('增量索引', () => {
  it('路径过滤：隐藏目录/依赖目录/敏感文件/非目标扩展名都不进队列', () => {
    expect(isIndexablePath(root, path.join(root, 'note.md'))).toBe(true);
    expect(isIndexablePath(root, path.join(root, '.hidden', 'a.md'))).toBe(false);
    expect(isIndexablePath(root, path.join(root, 'node_modules', 'a.md'))).toBe(false);
    expect(isIndexablePath(root, path.join(root, '.env'))).toBe(false);
    expect(isIndexablePath(root, path.join(root, 'image.png'))).toBe(false);
    expect(isIndexablePath(root, path.join(root, 'report.docx'))).toBe(true);
  });

  it('存盘 md → 5 秒内可被 kb.search 命中', async () => {
    watcher = startIndexWatcher({ db, roots: [root], debounceMs: 50, reconcileMs: 60_000 });
    const file = path.join(root, 'net-interest.md');
    await writeFile(file, '# 净息差\n\n净息差 1.83%，环比下降 12bp。\n', 'utf-8');

    const ok = await waitFor(() => {
      const res = searchIndex({ db, query: '净息差', limit: 5 });
      return res.hits.some((h) => h.path === file);
    });
    expect(ok).toBe(true);
    // 引用坐标能回读原文
    const hit = searchIndex({ db, query: '净息差', limit: 5 }).hits[0];
    expect(hit?.citation.locator).toContain('#L');
  });

  it('删除文件 → 索引条目消失（磁盘不动）', async () => {
    const file = path.join(root, 'net-interest.md');
    await unlink(file);
    const gone = await waitFor(() => {
      const rows = db.prepare('SELECT COUNT(*) AS n FROM files WHERE path = ?').get(file) as { n: number };
      return Number(rows.n) === 0;
    });
    expect(gone).toBe(true);
  });

  it('事件丢了也能追上：对账把「索引有、磁盘无」清掉，把新文件补上', async () => {
    // 造一条指向不存在文件的索引行（模拟漏掉的 delete 事件）
    const ghost = path.join(root, 'ghost.md');
    db.prepare(
      'INSERT INTO files(workspace_id, path, size, mtime, ext, sha256, sensitivity, text_status, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(1, ghost, 1, Date.now(), 'md', 'x', 'normal', 'indexed', new Date().toISOString());
    // 再造一个"磁盘有但没有事件"的文件
    const fresh = path.join(root, 'recovered.md');
    await writeFile(fresh, '# 对账补上\n\n这一段在事件漏掉时也能被索引。\n', 'utf-8');

    await watcher?.reconcileNow();

    const ghostRow = db.prepare('SELECT COUNT(*) AS n FROM files WHERE path = ?').get(ghost) as { n: number };
    expect(Number(ghostRow.n)).toBe(0);
    const freshRow = db.prepare('SELECT COUNT(*) AS n FROM files WHERE path = ?').get(fresh) as { n: number };
    expect(Number(freshRow.n)).toBe(1);
  });

  it('状态可自证：watching/processed/reconciled 有值', () => {
    const st = watcher?.state();
    expect(st?.watching).toBe(1);
    expect(st?.indexed).toBeGreaterThanOrEqual(2);
    expect(st?.reconciled).toBeGreaterThanOrEqual(2);
  });
});
