// 聊天 Markdown 渲染（纯 TS）—— 只输出白名单标签的 HTML，供消息气泡 `v-html`。
//
// 为什么自研：CSP 里没有 `unsafe-inline`，HTML 只能来自我们自己的生成器；而聊天只需要
// 标题/列表/引用/代码/粗斜体/链接这一层，引 `marked` + 净化库要动 lockfile、且 DOS 面更大。
//
// 🔴 安全模型（三条，缺一不可）：
//   1. **先转义再组标签**：所有文本都过 `escapeHtml`，输入里的 `<script>` 只会显示成字面量；
//   2. **链接协议白名单**：只认 http/https/mailto，`javascript:` / `data:` 降级为纯文本；
//   3. **代码块只转义不解析**：围栏里的内容不跑行内语法。
// 另外：未闭合的 ``` 容错到文本末尾；超过 `maxChars` 先截断并标记，避免一条消息把 DOM 撑爆。

export interface RenderOptions {
  /** 链接协议白名单，默认 http/https/mailto */
  linkSchemes?: string[];
  /** 单条消息最大渲染字符（默认 20000） */
  maxChars?: number;
}

export interface RenderedMarkdown {
  html: string;
  truncated: boolean;
  /** 输入里出现过的原始 HTML 尖括号个数（信息项，便于 UI 提示「已按文本显示」） */
  escapedHtml: number;
}

const DEFAULT_SCHEMES = ['http', 'https', 'mailto'];
const DEFAULT_MAX = 20_000;

export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(raw: string, schemes: string[]): string | null {
  const url = raw.trim();
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (!m) return null; // 相对路径/锚点也不放行：聊天里点开无意义，还可能是注入面
  if (!schemes.includes((m[1] ?? '').toLowerCase())) return null;
  return url;
}

/** 行内语法：代码 span → 粗体 → 斜体 → 链接（顺序不能反，反了会把标记吃进链接文本） */
function renderInline(text: string, schemes: string[]): string {
  const codeSpans: string[] = [];
  // 先抽出 `code`，避免里面的 `*` `[` 被当成语法
  let work = String(text ?? '').replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });

  let out = escapeHtml(work);
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, href: string) => {
    const safe = safeHref(href, schemes);
    if (!safe) return label;
    // safe 来自已转义过的文本：引号已是 &quot;，再转一次会变成 &amp;quot;（双重转义）
    return `<a href="${safe}" target="_blank" rel="noreferrer noopener">${label}</a>`;
  });

  return out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codeSpans[Number(i)] ?? '');
}

interface Block {
  type: 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'ul' | 'ol' | 'quote' | 'pre' | 'hr' | 'table';
  lines: string[];
  lang?: string;
  /** 表格行（含表头），已按 | 拆分 */
  rows?: string[][];
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const body = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return body.split('|').map((c) => c.trim());
}

function isBlockStart(line: string): boolean {
  return (
    /^#{1,4}\s+/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*```/.test(line) ||
    /^\s*(-{3,}|\*{3,})\s*$/.test(line)
  );
}

function parseBlocks(markdown: string): Block[] {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // 围栏代码块（未闭合 → 吃到末尾，容错）
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      const lang = (fence[1] ?? '').trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1; // 跳过闭合围栏
      blocks.push({ type: 'pre', lines: body, ...(lang ? { lang } : {}) });
      continue;
    }

    if (/^\s*```/.test(line)) continue; // 兜底，理论上不会到

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const type = (['h1', 'h2', 'h3', 'h4'] as const)[Math.min(level, 4) - 1] ?? 'h4';
      blocks.push({ type, lines: [heading[2] ?? ''] });
      i += 1;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push({ type: 'hr', lines: [] });
      i += 1;
      continue;
    }

    // 管道表格：`| a | b |` + `| --- | --- |` + 数据行
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? '')) {
      const rows: string[][] = [splitRow(line)];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i] ?? '')) {
        rows.push(splitRow(lines[i] ?? ''));
        i += 1;
      }
      blocks.push({ type: 'table', lines: [], rows });
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        body.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'quote', lines: body });
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
        body.push((lines[i] ?? '').replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', lines: body });
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? '')) {
        body.push((lines[i] ?? '').replace(/^\s*\d+[.)]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', lines: body });
      continue;
    }

    // 普通段落：吃到空行或下一个块起始
    const body: string[] = [];
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (current.trim().length === 0 || (body.length > 0 && isBlockStart(current))) break;
      body.push(current);
      i += 1;
    }
    blocks.push({ type: 'p', lines: body });
  }
  return blocks;
}

/** Markdown → 安全 HTML（白名单标签） */
export function renderMarkdown(markdown: string, opts: RenderOptions = {}): RenderedMarkdown {
  const schemes = opts.linkSchemes ?? DEFAULT_SCHEMES;
  const maxChars = Math.max(200, opts.maxChars ?? DEFAULT_MAX);
  const raw = String(markdown ?? '');
  const truncated = raw.length > maxChars;
  const source = truncated ? raw.slice(0, maxChars) : raw;
  const escapedHtml = (source.match(/</g) ?? []).length;

  const out: string[] = [];
  for (const block of parseBlocks(source)) {
    switch (block.type) {
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
        out.push(`<${block.type}>${renderInline(block.lines[0] ?? '', schemes)}</${block.type}>`);
        break;
      case 'hr':
        out.push('<hr />');
        break;
      case 'pre': {
        const cls = block.lang ? ` class="language-${escapeHtml(block.lang)}"` : '';
        out.push(`<pre><code${cls}>${escapeHtml(block.lines.join('\n'))}</code></pre>`);
        break;
      }
      case 'quote':
        out.push(`<blockquote>${renderInline(block.lines.join('\n'), schemes).replace(/\n/g, '<br />')}</blockquote>`);
        break;
      case 'ul':
        out.push(`<ul>${block.lines.map((l) => `<li>${renderInline(l, schemes)}</li>`).join('')}</ul>`);
        break;
      case 'ol':
        out.push(`<ol>${block.lines.map((l) => `<li>${renderInline(l, schemes)}</li>`).join('')}</ol>`);
        break;
      case 'table': {
        const rows = block.rows ?? [];
        const head = rows[0] ?? [];
        const body = rows.slice(1);
        const th = head.map((c) => `<th>${renderInline(c, schemes)}</th>`).join('');
        const tbody = body
          .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c, schemes)}</td>`).join('')}</tr>`)
          .join('');
        out.push(`<table><thead><tr>${th}</tr></thead><tbody>${tbody}</tbody></table>`);
        break;
      }
      case 'p':
      default:
        out.push(`<p>${renderInline(block.lines.join('\n'), schemes).replace(/\n/g, '<br />')}</p>`);
        break;
    }
  }

  return { html: out.join(''), truncated, escapedHtml };
}
