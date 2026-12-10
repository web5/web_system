import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { nowIso, type ToolContext, type ToolResult, type ToolSpec } from '@scenario/core';

export interface FileReadInput {
  path: string;
  maxBytes?: number;
}

export interface FileReadOutput {
  path: string;
  totalBytes: number;
  readBytes: number;
  truncated: boolean;
  lineCount: number;
  text: string;
}

const DEFAULT_MAX_BYTES = 64 * 1024;
const HARD_MAX_BYTES = 512 * 1024;

/** 敏感目录：与 D-17「索引时自动排除」同一口径，读文件时同样排除（凭证/私钥/浏览器凭据） */
const SENSITIVE_DIRS = ['/.ssh', '/.aws', '/.gnupg', '/.config/gh', '/Library/Keychains', '/.docker'];
const SENSITIVE_NAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
]);

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

export function isSensitivePath(absPath: string): boolean {
  const normalized = absPath.replace(/\\/g, '/');
  if (SENSITIVE_DIRS.some((dir) => normalized.includes(`${dir}/`) || normalized.endsWith(dir))) return true;
  return SENSITIVE_NAMES.has(path.basename(normalized).toLowerCase());
}

export function isInsideRoots(absPath: string, roots: string[]): boolean {
  const target = path.resolve(absPath);
  return roots.some((root) => {
    const base = path.resolve(expandHome(root));
    return target === base || target.startsWith(base + path.sep);
  });
}

function parseInput(input: unknown): { path: string; maxBytes: number } | { error: string } {
  if (typeof input !== 'object' || input === null) return { error: '输入必须是 { path, maxBytes? }' };
  const raw = input as Record<string, unknown>;
  const p = raw['path'];
  if (typeof p !== 'string' || p.trim().length === 0) return { error: 'path 必须是非空字符串' };
  const mb = raw['maxBytes'];
  const maxBytes = typeof mb === 'number' && mb > 0 ? Math.min(Math.floor(mb), HARD_MAX_BYTES) : DEFAULT_MAX_BYTES;
  return { path: p.trim(), maxBytes };
}

/**
 * 读本地文本文件。四道闸：敏感清单 → 白名单目录 → 二进制探测（NUL 字节）→ 截断上限。
 * 每个返回值都带 as_of：本地文件也必须有"这是什么时候读的"。
 */
export async function readTextFile(input: unknown, ctx: ToolContext): Promise<ToolResult<FileReadOutput>> {
  const asOf = nowIso();
  const parsed = parseInput(input);
  if ('error' in parsed) return { ok: false, error: parsed.error, as_of: asOf };

  const abs = path.resolve(expandHome(parsed.path));
  if (isSensitivePath(abs)) {
    return { ok: false, error: `拒绝读取：路径命中敏感清单（凭证/私钥）→ ${abs}`, as_of: asOf };
  }
  const roots = ctx.allowedRoots && ctx.allowedRoots.length > 0 ? ctx.allowedRoots : [homedir()];
  if (!isInsideRoots(abs, roots)) {
    return { ok: false, error: `拒绝读取：路径不在允许范围内 → ${abs}`, as_of: asOf };
  }

  try {
    const st = await stat(abs);
    if (!st.isFile()) return { ok: false, error: `不是普通文件：${abs}`, as_of: asOf };

    const readBytes = Math.min(st.size, parsed.maxBytes);
    const fh = await open(abs, 'r');
    try {
      const buf = Buffer.alloc(readBytes);
      await fh.read(buf, 0, readBytes, 0);
      if (buf.includes(0)) return { ok: false, error: `疑似二进制文件（含 NUL 字节），已拒绝：${abs}`, as_of: asOf };
      const text = buf.toString('utf-8');
      return {
        ok: true,
        as_of: asOf,
        data: {
          path: abs,
          totalBytes: st.size,
          readBytes,
          truncated: readBytes < st.size,
          lineCount: text.length === 0 ? 0 : text.split('\n').length,
          text,
        },
      };
    } finally {
      await fh.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, error: `文件不存在：${abs}`, as_of: asOf };
    if (code === 'EACCES') return { ok: false, error: `无读取权限：${abs}`, as_of: asOf };
    if (code === 'EISDIR') return { ok: false, error: `不是文件（是目录）：${abs}`, as_of: asOf };
    return { ok: false, error: (err as Error).message, as_of: asOf };
  }
}

export const fileReadTool: ToolSpec = {
  name: 'file.read',
  title: '读本地文本文件',
  description:
    '读取用户本机文本文件（默认上限 64KB，超出截断并标 truncated）。默认只允许 home 目录内，并拒绝凭证/私钥类路径。',
  risk: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '绝对路径，或 ~/ 开头' },
      maxBytes: { type: 'number', description: `读取上限字节数（默认 ${DEFAULT_MAX_BYTES}，硬上限 ${HARD_MAX_BYTES}）` },
    },
    required: ['path'],
  },
  run: readTextFile,
};
