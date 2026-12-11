# 设计方案 · fangcun-render

> 状态：已实现 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

这四项没有新架构，都是既有链路的收口修复：
渲染器加表格分支；行情适配层补单位换算；工具循环统一发 `done`；会话消息附卡片并在恢复时重建。

## 1. 改动点

| 需求 | 落点 | 做法 |
|---|---|---|
| FR-1 | `markdownRender.ts` | 识别 `|` 表头 + `---` 分隔行，输出 `<table>`，单元格走 `renderInline` |
| FR-2 | `quote.ts` | westock 市值 `yuanToYi` |
| FR-3 | `aiBridge.ts` | 最终作答/上限分支统一 `send({type:'done'})` |
| FR-4 | `conversations.ts` + `App.vue` | `StoredMessage.cards`；恢复会话时重建 `role:'tool'/'proposal'` 消息 |

## 2. 验证

单测 + 冒烟 + 一次 CDP 手工（重开文档看到工具卡/历史 diff 卡）。

## 3. 风险

| 风险 | 处置 |
|---|---|
| 表格过宽 | 外层滚动/单元格换行 |
| 历史提议误点 | 只读展示，无应用按钮 |
