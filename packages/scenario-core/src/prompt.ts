// 模型 prompt 组装（纯 TS）—— 决定「进模型的到底是哪段字」。
//
// 🔴 2026-12-10 用户实测踩到：在产物区贴了一篇文章，说「帮我把这篇按 markdown 格式化一下」，
//    模型回「没有提供文章内容」。原因是 `ai.run` 拿到了 docSnapshot（渲染层传了），
//    但主进程组 prompt 时**只用了 instruction**，产物区内容从没进过模型 —— 用户看到的是
//    「AI 说没内容」而不是「AI 没收到内容」，极易被误判成模型能力问题。
//
// 这里把「指令 + 产物区上下文」的拼装固定下来：
//   - 产物区非空就带上，并明确标出「这是当前产物区全文」；
//   - 有硬上限（默认 12000 字，与读文件链路同口径），截断要显式告知模型与用户；
//   - 产物区几乎为空（<20 字）时不带，避免把占位符当成用户文章塞进去。

export const DOC_PROMPT_LIMIT = 12000;
const MIN_DOC_CHARS = 10;
/** 编辑器初始占位文案：看起来像内容，其实不是用户写的东西 → 不往模型里塞 */
const PLACEHOLDER_PREFIXES = ['产物区（真源）', '产物区（占位）', '产物区（真源：'];

export interface ComposePromptInput {
  instruction: string;
  /** 渲染层给的产物区快照（纯文本） */
  docSnapshot?: string;
  /** 带上限，默认 DOC_PROMPT_LIMIT */
  docLimit?: number;
}

export interface ComposedPrompt {
  prompt: string;
  /** 实际带进模型的产物区字数（0 = 没带） */
  docChars: number;
  /** 是否因超限被截断 */
  truncated: boolean;
}

export function composeUserPrompt(input: ComposePromptInput): ComposedPrompt {
  const instruction = String(input.instruction ?? '').trim();
  const doc = String(input.docSnapshot ?? '').trim();
  const limit = Math.max(200, input.docLimit ?? DOC_PROMPT_LIMIT);

  const isPlaceholder = PLACEHOLDER_PREFIXES.some((p) => doc.startsWith(p));
  if (doc.length < MIN_DOC_CHARS || isPlaceholder) {
    return { prompt: instruction, docChars: 0, truncated: false };
  }

  const truncated = doc.length > limit;
  const body = truncated ? doc.slice(0, limit) : doc;
  const header =
    '以下是「当前产物区」的全文（用户在编辑器里正在写的东西）：' +
    (truncated ? `\n注意：正文已截断，只提供了前 ${limit} 字（原文 ${doc.length} 字）。` : '');
  const prompt = `${header}\n\n"""\n${body}\n"""\n\n用户要求：${instruction}`;
  return { prompt, docChars: body.length, truncated };
}
