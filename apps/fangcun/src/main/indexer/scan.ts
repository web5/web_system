import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { chunkText, profileForExt, tokensForIndex } from '@fangcun/core';
import { extractDocument, isExtractable } from './extract';
import {
  extOf,
  isExcludedDirName,
  isSensitivePath,
  PENDING_EXTENSIONS,
  TEXT_EXTENSIONS,
} from '../safety/paths';
import {
  deleteFileChunks,
  findFile,
  finishJob,
  insertChunks,
  startJob,
  upsertFile,
  upsertWorkspace,
  withTransaction,
  type TextStatus,
} from './db';

/**
 * 目录扫描 + 建索引。
 *
 * 口径（05 §4.4 / §5）：
 *   - 只读、只扫「用户声明的目录」；敏感目录与系统/依赖/缓存目录一律不进（safety/paths.ts）；
 *   - 单文件 16MB 上限，超了记 too_large，不阻塞队列；
 *   - docx/pdf/xlsx 这一版只记元数据（text_status=unsupported），正文抽取排 M1；
 *   - 增量靠 sha256 比对：内容没变就跳过，不重切块；
 *   - 扫完把「这次没见到的文件」标记删除，删除也只删索引，不动用户磁盘。
 */

export const MAX_FILE_BYTES = 16 * 1024 * 1024;
const HASH_FULL_LIMIT = 4 * 1024 * 1024;
const MAX_DEPTH = 16;

export interface ScanOptions {
  db: DatabaseSync;
  /** 要索引的根目录（已通过白名单与敏感检查） */
  root: string;
  maxFiles?: number;
  maxFileBytes?: number;
  signal?: AbortSignal;
  onProgress?: (p: ScanProgress) => void;
}

export interface ScanProgress {
  phase: 'walk' | 'index' | 'done';
  scanned: number;
  indexed: number;
  chunks: number;
  current?: string;
}

export interface ScanResult {
  root: string;
  scanned: number;
  indexed: number;
  skipped: number;
  unsupported: number;
  tooLarge: number;
  failed: number;
  missingRemoved: number;
  chunks: number;
  truncated: boolean;
  durationMs: number;
  asOf: string;
}

function sha256Of(buf: Buffer, size: number): string {
  const h = createHash('sha256');
  if (size <= HASH_FULL_LIMIT) {
    h.update(buf);
  } else {
    // 大文件取首尾各 2MB：足够判「内容变了」，又不把 20MB 全算一遍
    h.update(buf.subarray(0, 2 * 1024 * 1024));
    h.update(buf.subarray(Math.max(0, buf.length - 2 * 1024 * 1024)));
  }
  h.update(`|${size}`);
  return h.digest('hex');
}

export interface FileCandidate {
  path: string;
  size: number;
  mtime: number;
  ext: string;
}

export async function walkFiles(
  root: string,
  opts: { maxFiles: number; signal?: AbortSignal; onProgress?: ScanOptions['onProgress'] },
): Promise<{ files: FileCandidate[]; truncated: boolean }> {
  const files: FileCandidate[] = [];
  let truncated = false;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (opts.signal?.aborted) throw Object.assign(new Error('扫描已中止'), { name: 'AbortError' });
    if (depth > MAX_DEPTH) return;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 无权限 / 目录消失：跳过，不中断整次扫描
    }

    for (const entry of entries) {
      if (truncated) return;
      if (opts.signal?.aborted) throw Object.assign(new Error('扫描已中止'), { name: 'AbortError' });
      const full = path.join(dir, entry.name);
      if (isSensitivePath(full)) continue;

      if (entry.isSymbolicLink()) continue; // 不跟软链，避免环与越界
      if (entry.isDirectory()) {
        if (isExcludedDirName(entry.name)) continue;
        await visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = extOf(entry.name);
      if (!TEXT_EXTENSIONS.has(ext) && !PENDING_EXTENSIONS.has(ext)) continue;

      let st;
      try {
        st = await stat(full);
      } catch {
        continue;
      }
      files.push({ path: full, size: st.size, mtime: Math.floor(st.mtimeMs), ext });
      if (files.length % 200 === 0) {
        opts.onProgress?.({ phase: 'walk', scanned: files.length, indexed: 0, chunks: 0, current: full });
      }
      if (files.length >= opts.maxFiles) {
        truncated = true;
        return;
      }
    }
  };

  await visit(root, 0);
  return { files, truncated };
}

interface IndexOneResult {
  status: TextStatus;
  chunks: number;
  reused: boolean;
}

async function indexOneFile(
  db: DatabaseSync,
  workspaceId: number,
  file: FileCandidate,
  maxFileBytes: number,
): Promise<IndexOneResult> {
  const asOf = new Date().toISOString();

  const pending = PENDING_EXTENSIONS.has(file.ext);
  const extractable = isExtractable(file.ext);
  if (pending && !extractable) {
    upsertFile(db, {
      workspaceId,
      path: file.path,
      size: file.size,
      mtime: file.mtime,
      ext: file.ext,
      sha256: `pending:${file.size}:${file.mtime}`,
      textStatus: 'unsupported',
      detail: `${file.ext} 暂不抽正文（M1 支持 docx/xlsx/pdf）`,
      indexedAt: asOf,
    });
    return { status: 'unsupported', chunks: 0, reused: false };
  }

  if (file.size > maxFileBytes) {
    upsertFile(db, {
      workspaceId,
      path: file.path,
      size: file.size,
      mtime: file.mtime,
      ext: file.ext,
      sha256: `too-large:${file.size}:${file.mtime}`,
      textStatus: 'too_large',
      indexedAt: asOf,
    });
    return { status: 'too_large', chunks: 0, reused: false };
  }

  let buf: Buffer;
  try {
    buf = await readFile(file.path);
  } catch (err) {
    upsertFile(db, {
      workspaceId,
      path: file.path,
      size: file.size,
      mtime: file.mtime,
      ext: file.ext,
      sha256: `error:${(err as Error).message}`,
      textStatus: 'error',
      indexedAt: asOf,
    });
    return { status: 'error', chunks: 0, reused: false };
  }

  if (!extractable && buf.subarray(0, 8192).includes(0)) {
    upsertFile(db, {
      workspaceId,
      path: file.path,
      size: file.size,
      mtime: file.mtime,
      ext: file.ext,
      sha256: `binary:${file.size}:${file.mtime}`,
      textStatus: 'binary',
      indexedAt: asOf,
    });
    return { status: 'binary', chunks: 0, reused: false };
  }

  const sha = sha256Of(buf, file.size);
  const existing = findFile(db, file.path);
  if (existing && existing.sha256 === sha && existing.text_status === 'indexed') {
    return { status: 'indexed', chunks: 0, reused: true };
  }

  // docx / xlsx：抽正文（抽不出写原因，绝不入空块 —— spec FR-13 / B5）
  if (extractable) {
    try {
      const outcome = extractDocument(file.ext, buf);
      const officeChunks: Array<{
        kind: string;
        ordinal: number;
        headingPath: string;
        lineStart: number;
        lineEnd: number;
        charStart: number;
        charEnd: number;
        text: string;
        page?: number | null;
        tokens: string;
      }> = [];
      for (const seg of outcome.segments) {
        const parts = chunkText(seg.text, { profile: seg.profile });
        for (const c of parts) {
          const heading = seg.headingPath.length > 0 ? seg.headingPath : c.headingPath;
          officeChunks.push({
            kind: seg.kind,
            ordinal: officeChunks.length,
            headingPath: heading,
            lineStart: c.lineStart,
            lineEnd: c.lineEnd,
            charStart: c.charStart,
            charEnd: c.charEnd,
            text: c.text,
            page: seg.page ?? null,
            tokens: tokensForIndex(`${heading} ${heading} ${c.text}`),
          });
        }
      }
      withTransaction(db, () => {
        const id = upsertFile(db, {
          workspaceId,
          path: file.path,
          size: file.size,
          mtime: file.mtime,
          ext: file.ext,
          sha256: sha,
          textStatus: officeChunks.length === 0 ? 'empty' : 'indexed',
          detail: outcome.note,
          indexedAt: asOf,
        });
        deleteFileChunks(db, id);
        if (officeChunks.length > 0) insertChunks(db, id, officeChunks);
      });
      return {
        status: officeChunks.length === 0 ? 'empty' : 'indexed',
        chunks: officeChunks.length,
        reused: false,
      };
    } catch (err) {
      upsertFile(db, {
        workspaceId,
        path: file.path,
        size: file.size,
        mtime: file.mtime,
        ext: file.ext,
        sha256: sha,
        textStatus: 'unsupported',
        detail: (err as Error).message,
        indexedAt: asOf,
      });
      return { status: 'unsupported', chunks: 0, reused: false };
    }
  }

  let text: string;
  try {
    // 严格 UTF-8：GBK/GB18030 在这版会落到 error（M1 用 iconv-lite 扩展），不静默出乱码
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    upsertFile(db, {
      workspaceId,
      path: file.path,
      size: file.size,
      mtime: file.mtime,
      ext: file.ext,
      sha256: sha,
      textStatus: 'binary',
      indexedAt: asOf,
    });
    return { status: 'binary', chunks: 0, reused: false };
  }

  const profile = profileForExt(file.ext);
  const chunks = chunkText(text, { profile });
  withTransaction(db, () => {
    const id = upsertFile(db, {
      workspaceId,
      path: file.path,
      size: file.size,
      mtime: file.mtime,
      ext: file.ext,
      sha256: sha,
      textStatus: chunks.length === 0 ? 'empty' : 'indexed',
      indexedAt: asOf,
    });
    deleteFileChunks(db, id);
    if (chunks.length > 0) {
      insertChunks(
        db,
        id,
        chunks.map((c) => ({
          kind: c.kind,
          ordinal: c.ordinal,
          headingPath: c.headingPath,
          lineStart: c.lineStart,
          lineEnd: c.lineEnd,
          charStart: c.charStart,
          charEnd: c.charEnd,
          text: c.text,
          // 标题路径也进检索：问「风险提示」时能命中该节正文，而不只命中标题行
          tokens: tokensForIndex(`${c.headingPath} ${c.headingPath} ${c.text}`),
        })),
      );
    }
  });

  return { status: chunks.length === 0 ? 'empty' : 'indexed', chunks: chunks.length, reused: false };
}

/** 单文件索引：不扫目录、不清理其它文件；用于用户明确「索引这个文件」 */
export async function indexSingleFile(
  db: DatabaseSync,
  filePath: string,
): Promise<IndexOneResult> {
  const st = await stat(filePath);
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const workspaceId = upsertWorkspace(db, path.dirname(filePath));
  return indexOneFile(db, workspaceId, { path: filePath, size: st.size, mtime: st.mtimeMs, ext }, MAX_FILE_BYTES);
}

export async function scanAndIndex(opts: ScanOptions): Promise<ScanResult> {
  const started = Date.now();
  const { db, root } = opts;
  const maxFiles = opts.maxFiles ?? 20000;
  const maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const asOf = new Date().toISOString();

  const workspaceId = upsertWorkspace(db, root);
  const jobId = startJob(db, 'scan', root);

  try {
    const { files, truncated } = await walkFiles(root, {
      maxFiles,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });

    let indexed = 0;
    let skipped = 0;
    let unsupported = 0;
    let tooLarge = 0;
    let failed = 0;
    let chunks = 0;
    const seen = new Set<string>();

    for (let i = 0; i < files.length; i += 1) {
      if (opts.signal?.aborted) throw Object.assign(new Error('索引已中止'), { name: 'AbortError' });
      const file = files[i];
      seen.add(file.path);
      try {
        const one = await indexOneFile(db, workspaceId, file, maxFileBytes);
        if (one.reused) skipped += 1;
        else if (one.status === 'indexed' || one.status === 'empty') indexed += 1;
        else if (one.status === 'unsupported') unsupported += 1;
        else if (one.status === 'too_large') tooLarge += 1;
        else failed += 1;
        chunks += one.chunks;
      } catch {
        failed += 1;
      }
      if (i % 20 === 0) {
        opts.onProgress?.({ phase: 'index', scanned: files.length, indexed, chunks, current: file.path });
      }
    }

    // 对账：这一轮没见到的文件 → 从索引里移除（只删索引，不动磁盘）
    let missingRemoved = 0;
    const known = db
      .prepare('SELECT id, path FROM files WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ id: number; path: string }>;
    for (const row of known) {
      if (seen.has(String(row.path))) continue;
      deleteFileChunks(db, Number(row.id));
      db.prepare('DELETE FROM files WHERE id = ?').run(Number(row.id));
      missingRemoved += 1;
    }

    const result: ScanResult = {
      root,
      scanned: files.length,
      indexed,
      skipped,
      unsupported,
      tooLarge,
      failed,
      missingRemoved,
      chunks,
      truncated,
      durationMs: Date.now() - started,
      asOf,
    };
    finishJob(
      db,
      jobId,
      'ok',
      `scanned=${files.length} indexed=${indexed} skipped=${skipped} unsupported=${unsupported} tooLarge=${tooLarge} failed=${failed} chunks=${chunks} removed=${missingRemoved}${truncated ? ' truncated' : ''}`,
    );
    opts.onProgress?.({ phase: 'done', scanned: files.length, indexed, chunks });
    return result;
  } catch (err) {
    finishJob(db, jobId, (err as Error).name === 'AbortError' ? 'aborted' : 'error', (err as Error).message, 0);
    throw err;
  }
}
