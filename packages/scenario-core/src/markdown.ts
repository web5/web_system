// Tiptap / ProseMirror 文档 → Markdown（纯 TS）。
//
// 为什么必须有这一层：产物 bundle 的真源是 `04-article/draft-v1.md`（markdown）。
// 而编辑器取文本只有 `editor.getText()`（**纯文本**，标题/列表/引用全部压平）——
// 直接存它会把用户写好的 `# 标题`、`- 列表`、`> 引用` 一次性毁掉，重开就变一坨段落。
// 所以保存（含自动保存）统一走这里：按节点类型序列化回 markdown。
//
// 覆盖范围 = StarterKit 里产物区实际会用的节点：heading / paragraph / bulletList /
// orderedList / listItem / blockquote / codeBlock / hardBreak / horizontalRule。

interface PmNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: PmNode[];
  marks?: Array<{ type?: string }>;
}

const HEADING_PREFIX = ['#', '##', '###', '####', '#####', '######'];

function escapeInline(text: string): string {
  // 只处理会破坏结构的字符；中文标点与普通文本保持原样（别把用户正文改得面目全非）
  return text.replace(/([\\`*_[\]]|\n)/g, (m) => (m === '\n' ? '\n' : `\\${m}`));
}

function textOf(node: PmNode): string {
  if (typeof node.text === 'string') return escapeInline(node.text);
  return (node.content ?? []).map(textOf).join('');
}

function serializeNode(node: PmNode, depth: number): string {
  const children = node.content ?? [];
  switch (node.type) {
    case 'doc':
      return children.map((c) => serializeNode(c, depth)).join('\n\n');
    case 'heading': {
      const level = typeof node.attrs?.['level'] === 'number' ? (node.attrs['level'] as number) : 1;
      return `${HEADING_PREFIX[Math.min(Math.max(level, 1), 6) - 1]} ${textOf(node)}`.trimEnd();
    }
    case 'paragraph': {
      const text = textOf(node);
      return text.length > 0 ? text : '';
    }
    case 'blockquote':
      return children
        .map((c) => serializeNode(c, depth))
        .join('\n\n')
        .split('\n')
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n');
    case 'bulletList':
      return children.map((c) => serializeNode(c, depth)).filter(Boolean).join('\n');
    case 'orderedList':
      return children
        .map((c, i) => serializeNode(c, depth).replace(/^- /, `${i + 1}. `))
        .filter(Boolean)
        .join('\n');
    case 'listItem': {
      const indent = '  '.repeat(depth);
      return children
        .map((c, i) => {
          const inner =
            c.type === 'paragraph' ? textOf(c) : serializeNode(c, depth + 1);
          return i === 0 ? `${indent}- ${inner}` : inner.split('\n').map((l) => `${indent}  ${l}`).join('\n');
        })
        .join('\n');
    }
    case 'codeBlock':
      return ['```', textOf(node), '```'].join('\n');
    case 'hardBreak':
      return '\n';
    case 'horizontalRule':
      return '---';
    case 'table': {
      const rows = children
        .filter((c) => c.type === 'tableRow')
        .map((row) =>
          (row.content ?? []).map((cell) =>
            textOf(cell).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim(),
          ),
        );
      if (rows.length === 0) return '';
      const header = rows[0] as string[];
      const sep = header.map(() => '---');
      return [
        `| ${header.join(' | ')} |`,
        `| ${sep.join(' | ')} |`,
        ...rows.slice(1).map((r) => `| ${r.join(' | ')} |`),
      ].join('\n');
    }
    default:
      // 未知节点：退化成文本，不丢内容（宁可丢格式，不丢字）
      return textOf(node);
  }
}

/** ProseMirror JSON → Markdown；压掉超过两个的连续空行 */
export function docJsonToMarkdown(json: unknown): string {
  if (typeof json !== 'object' || json === null) return '';
  const md = serializeNode(json as PmNode, 0)
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return md.length > 0 ? `${md}\n` : '';
}
