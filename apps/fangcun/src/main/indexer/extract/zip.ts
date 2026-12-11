import { inflateRawSync } from 'node:zlib';

/**
 * 极简 ZIP 读取（docx / xlsx 用）—— spec fangcun-space-index FR-10/11。
 *
 * 为什么自己写而不是装 jszip：
 *   仓库 lockfile 手工维护（pnpm 9 格式 + pnpm 11 装树），加依赖要手补 importer 且容易刷整篇；
 *   docx/xlsx 只需要「按名读条目 + deflate 解压」这一件事，`node:zlib` 已够。
 *
 * 口径：
 *   - 只读中央目录（末尾 EOCD），不猜、不顺扫；
 *   - 支持 stored(0) / deflate(8)，其它压缩方式明确报「不支持」；
 *   - 三道上限防解压炸弹：条目数、单条目解压后大小、累计解压大小。
 */

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
}

const DEFAULT_LIMITS: ZipLimits = {
  maxEntries: 5000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
};

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

export interface ZipReader {
  names: () => string[];
  has: (name: string) => boolean;
  sizeOf: (name: string) => number;
  read: (name: string) => Buffer | null;
  text: (name: string) => string | null;
}

/** 小端读取工具 */
function u16(buf: Buffer, at: number): number {
  return buf.readUInt16LE(at);
}
function u32(buf: Buffer, at: number): number {
  return buf.readUInt32LE(at);
}

function findEocd(buf: Buffer): number {
  const start = Math.max(0, buf.length - EOCD_MIN - MAX_COMMENT);
  for (let i = buf.length - EOCD_MIN; i >= start; i -= 1) {
    if (u32(buf, i) === SIG_EOCD) return i;
  }
  throw new ZipError('不是有效的 ZIP/Office 文件（找不到目录结尾）');
}

export function openZip(buf: Buffer, limits: Partial<ZipLimits> = {}): ZipReader {
  const lim: ZipLimits = { ...DEFAULT_LIMITS, ...limits };
  if (buf.length < EOCD_MIN) throw new ZipError('文件过小，不是有效的 docx/xlsx');

  const eocd = findEocd(buf);
  const totalEntries = u16(buf, eocd + 10);
  const cdSize = u32(buf, eocd + 12);
  const cdOffset = u32(buf, eocd + 16);
  if (totalEntries > lim.maxEntries) throw new ZipError(`条目过多（${totalEntries} > ${lim.maxEntries}）`);
  if (cdOffset + cdSize > buf.length) throw new ZipError('目录区间越界，文件可能已损坏');

  const entries = new Map<string, ZipEntry>();
  let at = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (at + 46 > buf.length || u32(buf, at) !== SIG_CEN) throw new ZipError('中央目录损坏');
    const method = u16(buf, at + 10);
    const compressedSize = u32(buf, at + 20);
    const size = u32(buf, at + 24);
    const nameLen = u16(buf, at + 28);
    const extraLen = u16(buf, at + 30);
    const commentLen = u16(buf, at + 32);
    const localOffset = u32(buf, at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    entries.set(name, { name, method, compressedSize, size, localOffset });
    at += 46 + nameLen + extraLen + commentLen;
  }

  const read = (name: string): Buffer | null => {
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.size > lim.maxEntryBytes) {
      throw new ZipError(`条目过大（${entry.name}：${entry.size} 字节）`);
    }
    const lo = entry.localOffset;
    if (lo + 30 > buf.length || u32(buf, lo) !== SIG_LOCAL) throw new ZipError(`本地头损坏：${name}`);
    const nameLen = u16(buf, lo + 26);
    const extraLen = u16(buf, lo + 28);
    const dataStart = lo + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) throw new ZipError(`条目数据越界：${name}`);
    const raw = buf.subarray(dataStart, dataEnd);
    if (entry.method === 0) return Buffer.from(raw);
    if (entry.method === 8) {
      const out = inflateRawSync(raw);
      if (out.length > lim.maxEntryBytes || out.length > lim.maxTotalBytes) {
        throw new ZipError(`解压后过大：${name}`);
      }
      return out;
    }
    throw new ZipError(`不支持的压缩方式 ${entry.method}：${name}`);
  };

  return {
    names: () => [...entries.keys()],
    has: (name: string) => entries.has(name),
    sizeOf: (name: string) => entries.get(name)?.size ?? 0,
    read,
    text: (name: string) => {
      const b = read(name);
      return b === null ? null : b.toString('utf8');
    },
  };
}
