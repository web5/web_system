import { inflateSync } from 'node:zlib';
import { ExtractError } from './errors';

/**
 * PDF 正文抽取（spec fangcun-space-index FR-12/FR-13）—— 零依赖，只管「有文本层的 pdf」。
 *
 * 口径（先声明边界，免得被当成万能）：
 *   - 只抽**文本层**：扫描件（整页图片）抽不出 → 明确报「无文本层，需 OCR」，不猜；
 *   - 用 `ToUnicode` CMap 解码 CID/Identity-H（中文 pdf 的常见形态）；没有 CMap 的走 latin1；
 *   - 多字体共用同一 CMap 会串（已知限制）：遇到就优先按「码位能否映射」判定，抽不出比抽错好；
 *   - 一个 content stream 当一页（绝大多数生成器如此），页码 = 出现顺序，不解析 page tree。
 *
 * 为什么不上 pdfjs-dist：包体 ~10MB + 要手工维护 lockfile；M1 的验收是「常见研报能搜到正文」，
 * 抽不出的必须能说清原因（加密/扫描件/字体无映射），这比堆一个解析器更符合产品口径。
 */

const MAX_STREAMS = 2000;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MIN_TEXT_CHARS = 40;

export interface PdfPage {
  /** 1-based 页码（按 content stream 出现顺序） */
  no: number;
  text: string;
}

export interface PdfExtract {
  pages: PdfPage[];
  /** 实际参与解码的 content stream 数（含空页） */
  streams: number;
  /** 是否用到了 ToUnicode（决定中文能不能读对） */
  usedToUnicode: boolean;
}

interface PdfObject {
  num: number;
  body: string;
}

/** 找 `N 0 obj … endobj`；不解析 xref（破损 xref 的 pdf 反而更好读） */
function collectObjects(raw: string): PdfObject[] {
  const out: PdfObject[] = [];
  const re = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out.push({ num: Number(m[1]), body: m[2] });
  }
  return out;
}

function streamData(body: string): { dict: string; data: Buffer } | null {
  const at = body.indexOf('stream');
  if (at < 0) return null;
  const dict = body.slice(0, at);
  let start = at + 'stream'.length;
  if (body[start] === '\r') start += 1;
  if (body[start] === '\n') start += 1;
  const end = body.indexOf('endstream', start);
  if (end < 0) return null;
  return { dict, data: Buffer.from(body.slice(start, end), 'latin1') };
}

function decodeStream(dict: string, data: Buffer): string | null {
  try {
    if (/\/FlateDecode/.test(dict)) return inflateSync(data).toString('latin1');
    if (/\/Filter/.test(dict)) return null; // DCT/JPEG、LZW 等不处理
    return data.toString('latin1');
  } catch {
    return null;
  }
}

/** 十六进制串 → 字节（PDF <...> 允许空白） */
function hexBytes(hex: string): number[] {
  const clean = hex.replace(/[^0-9A-Fa-f]/g, '');
  const out: number[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) out.push(Number.parseInt(clean.slice(i, i + 2), 16));
  return out;
}

/** UTF-16BE 字节 → 字符串（ToUnicode 的目标编码） */
function utf16be(bytes: number[]): string {
  let s = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  if (bytes.length % 2 === 1) s += String.fromCharCode(bytes[bytes.length - 1]);
  return s;
}

interface Cmap {
  map: Map<number, string>;
  /** 源码位宽度（多为 1 或 2 字节） */
  width: number;
}

function parseCmap(text: string): Cmap {
  const map = new Map<number, string>();
  let width = 2;

  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
  let m: RegExpExecArray | null;
  while ((m = bfchar.exec(text)) !== null) {
    const pairRe = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g;
    let p: RegExpExecArray | null;
    while ((p = pairRe.exec(m[1])) !== null) {
      const src = hexBytes(p[1]);
      if (src.length > 0) width = src.length;
      const code = src.reduce((n, b) => (n << 8) | b, 0);
      map.set(code, utf16be(hexBytes(p[2])));
    }
  }

  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrange.exec(text)) !== null) {
    const rangeRe = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(<([0-9A-Fa-f\s]+)>|\[([^\]]*)\])/g;
    let r: RegExpExecArray | null;
    while ((r = rangeRe.exec(m[1])) !== null) {
      const lo = hexBytes(r[1]);
      const hi = hexBytes(r[2]);
      if (lo.length === 0 || hi.length === 0) continue;
      width = lo.length;
      const from = lo.reduce((n, b) => (n << 8) | b, 0);
      const to = hi.reduce((n, b) => (n << 8) | b, 0);
      if (r[4] !== undefined) {
        const dst = hexBytes(r[4]);
        const base = dst.reduce((n, b) => (n << 8) | b, 0);
        for (let code = from; code <= to && code - from < 65535; code += 1) {
          map.set(code, String.fromCharCode(base + (code - from)));
        }
      } else if (r[5] !== undefined) {
        const items = [...r[5].matchAll(/<([0-9A-Fa-f\s]+)>/g)].map((x) => x[1]);
        items.forEach((hex, i) => {
          if (from + i <= to) map.set(from + i, utf16be(hexBytes(hex)));
        });
      }
    }
  }
  return { map, width };
}

/** PDF 字符串转义：\n \r \t \b \f \( \) \\ \ddd */
function unescapeLiteral(s: string): string {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_m, esc: string) => {
    switch (esc) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '(':
        return '(';
      case ')':
        return ')';
      case '\\':
        return '\\';
      default:
        return String.fromCharCode(Number.parseInt(esc, 8));
    }
  });
}

const CJK_RE = /[\u3000-\u9fff\uff00-\uffef]/;

/** 用 CMap 解一串字节；映射不全时退回 latin1（避免整段变空白） */
function decodeBytes(bytes: number[], cmap: Cmap | null): string {
  if (bytes.length === 0) return '';
  if (cmap && cmap.map.size > 0 && cmap.width >= 1) {
    const w = cmap.width;
    if (bytes.length % w !== 0) {
      // 长度对不上：可能是混合字体，退回 latin1
      return Buffer.from(bytes).toString('latin1');
    }
    let mapped = 0;
    let out = '';
    for (let i = 0; i < bytes.length; i += w) {
      let code = 0;
      for (let k = 0; k < w; k += 1) code = (code << 8) | bytes[i + k];
      const ch = cmap.map.get(code);
      if (ch === undefined) {
        out += '\uFFFD';
      } else {
        mapped += 1;
        out += ch;
      }
    }
    if (mapped / (bytes.length / w) >= 0.6) return out;
  }
  return Buffer.from(bytes).toString('latin1');
}

interface TextRun {
  literal: string;
  hex: string;
}

/**
 * 从一个 content stream 里按出现顺序取文本运行（Tj / TJ / ' / "）。
 *
 * 🔴 必须是**线性扫描**，不能用嵌套量词的正则：`\[...(?:[^\[\]]|\(...\))*\]` 在长内容流上
 * 会灾难性回溯（实测一次冒烟就挂 60s 不返回）。这里手写字符扫描器，O(n) 且可控。
 */
function textRuns(stream: string): TextRun[] {
  const runs: TextRun[] = [];
  /** 当前操作符之前收集到的字符串（TJ 数组里会有多个） */
  let pending: TextRun[] = [];
  let i = 0;
  const n = stream.length;

  const emit = (): void => {
    for (const r of pending) runs.push(r);
    pending = [];
  };

  while (i < n) {
    const ch = stream[i];

    // 注释：% 到行尾
    if (ch === '%') {
      const nl = stream.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }

    // 字面量字符串 (...)，支持转义与嵌套括号
    if (ch === '(') {
      let depth = 1;
      let out = '';
      i += 1;
      while (i < n && depth > 0) {
        const c = stream[i];
        if (c === '\\') {
          out += c + (stream[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (c === '(') depth += 1;
        if (c === ')') {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
        out += c;
        i += 1;
      }
      pending.push({ literal: unescapeLiteral(out), hex: '' });
      continue;
    }

    // 十六进制字符串 <...>（排除字典起始 <<）
    if (ch === '<' && stream[i + 1] !== '<') {
      let out = '';
      i += 1;
      while (i < n && stream[i] !== '>') {
        out += stream[i];
        i += 1;
      }
      i += 1;
      pending.push({ literal: '', hex: out });
      continue;
    }

    // 操作符（字母 / 引号 / 星号）
    if (/[A-Za-z'"*]/.test(ch)) {
      let op = '';
      while (i < n && /[A-Za-z0-9'"*]/.test(stream[i])) {
        op += stream[i];
        i += 1;
      }
      if (op === 'Tj' || op === "'" || op === '"' || op === 'TJ') emit();
      else pending = []; // 其它操作符：丢弃已收集的操作数（不是文本）
      continue;
    }

    i += 1;
  }
  return runs;
}

function runBytes(run: TextRun): number[] {
  if (run.hex.length > 0) return hexBytes(run.hex);
  return [...Buffer.from(run.literal, 'latin1')];
}

/** 页面文本清洗：去掉控制字符、合并空白、按行保留 */
function cleanText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

export function extractPdf(buf: Buffer): PdfExtract {
  const raw = buf.toString('latin1');
  if (!raw.startsWith('%PDF')) throw new ExtractError('不是有效的 PDF（缺 %PDF 头）');
  if (/\/Encrypt\b/.test(raw)) throw new ExtractError('PDF 已加密，无法抽取正文');

  const objects = collectObjects(raw).slice(0, MAX_STREAMS);
  if (objects.length === 0) throw new ExtractError('PDF 结构异常（找不到对象）');

  const maps: Cmap[] = [];
  const contents: string[] = [];
  let total = 0;

  for (const obj of objects) {
    const s = streamData(obj.body);
    if (!s) continue;
    const decoded = decodeStream(s.dict, s.data);
    if (decoded === null) continue;
    total += decoded.length;
    if (total > MAX_TOTAL_BYTES || decoded.length > MAX_STREAM_BYTES) continue;
    if (/beginbfchar|beginbfrange/.test(decoded)) {
      maps.push(parseCmap(decoded));
      continue;
    }
    if (/\bBT\b/.test(decoded) && /\bT[Jj]\b/.test(decoded)) contents.push(decoded);
  }

  // 合并所有 CMap：多字体同名码位会覆盖，但比"整篇不可读"强；映射不全时 decodeBytes 会退回 latin1
  const merged = new Map<number, string>();
  let width = 2;
  for (const m of maps) {
    if (m.width > 0) width = m.width;
    for (const [k, v] of m.map) merged.set(k, v);
  }
  const cmap: Cmap | null = merged.size > 0 ? { map: merged, width } : null;

  const pages: PdfPage[] = [];
  for (const content of contents) {
    const runs = textRuns(content);
    let text = '';
    for (const run of runs) text += decodeBytes(runBytes(run), cmap);
    const cleaned = cleanText(text.replace(/\uFFFD/g, ''));
    if (cleaned.trim().length === 0) continue;
    // 噪声过滤：至少要有一定比例的可读字符（CJK / 拉丁字母 / 数字）
    const letters = (cleaned.match(/[A-Za-z0-9\u4e00-\u9fff\u3000-\u303f]/g) ?? []).length;
    if (letters / cleaned.length < 0.5) continue;
    pages.push({ no: pages.length + 1, text: cleaned });
  }

  const totalChars = pages.reduce((n, p) => n + p.text.length, 0);
  if (totalChars < MIN_TEXT_CHARS) {
    throw new ExtractError('PDF 没有可抽取的文本层（可能是扫描件，需要 OCR）');
  }
  const hasCjk = pages.some((p) => CJK_RE.test(p.text));
  return {
    pages,
    streams: contents.length,
    usedToUnicode: cmap !== null && hasCjk,
  };
}
