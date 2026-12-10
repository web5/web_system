// 消息折叠（纯 TS）—— 会话很长时只保留最近 N 条，避免 DOM 无上限增长。
//
// 口径：折叠是**视图层**行为，不删数据（消息仍在内存，展开即可看全部）；
// 阈值按条数而不是高度：高度依赖渲染后的 Markdown，算起来既慢又不稳。

export interface FoldResult<T> {
  visible: T[];
  hidden: number;
}

export function foldMessages<T>(messages: T[], limit: number, expanded = false): FoldResult<T> {
  const list = Array.isArray(messages) ? messages : [];
  const max = Math.max(0, Math.floor(limit));
  if (expanded || max === 0 || list.length <= max) return { visible: list, hidden: 0 };
  return { visible: list.slice(list.length - max), hidden: list.length - max };
}
