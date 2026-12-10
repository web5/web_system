# 设计方案 · scenario-desktop-chat-v2

> 状态：方案设计中 ｜ 2026-12-10
> 上游：[`requirements.md`](./requirements.md)（判据的单一事实源，本文件不复述）

## 0. 结论先行

**自研一个 200 行的安全 Markdown 渲染器**（`packages/scenario-core/src/markdownRender.ts`），
输出只含白名单标签的 HTML 字符串，由 `v-html` 挂到消息气泡里；工具结果与证据做成两类卡片组件，
数据仍走现有 `ChatMessage` 结构（只加字段，不改事件协议）。不引第三方 Markdown 库：
CSP 无 `unsafe-inline`、仓库加依赖要手改 lockfile，且我们只需要聊天级渲染（不含表格/脚注）。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 自研白名单渲染器 | 手写 tokenizer → 白名单标签 | 需要自己覆盖 XSS 与嵌套 | **选**：可控、可单测、零依赖 |
| B `marked` + `DOMPurify` | 成熟库 + 净化 | 两个新依赖 + lockfile 手改；DOMPurify 依赖 DOM | 不选（本机/打包成本 > 收益） |
| C 只做换行 + 粗体 | 最小 highlight | 满足不了代码/列表/引用 | 不选（等于没解决粗糙感） |

## 2. 数据与接口

```ts
// packages/scenario-core/src/markdownRender.ts
export interface RenderOptions {
  /** 链接协议白名单，默认 http/https/mailto */
  linkSchemes?: string[];
  /** 单条消息最大渲染字符，超出截断并给 truncated 标记（默认 20000） */
  maxChars?: number;
}
export interface RenderedMarkdown {
  html: string;
  truncated: boolean;
  /** 便于 UI 提示：渲染时被丢弃/转义的原始 HTML 片段数 */
  escapedHtml: number;
}
export function renderMarkdown(md: string, opts?: RenderOptions): RenderedMarkdown;
```

**支持的结构（白名单）**：`h1–h4`、`p`、`ul/ol/li`、`blockquote`、`pre>code`、`hr`、
行内 `strong/em/code/a`、硬换行。
**不支持**：表格、图片、内联 HTML、脚注、数学公式（一律降级为文本）。

安全规则：
1. 先对全文做 HTML 转义（`& < > " '`），再按行/内联规则生成标签 —— 输入里的标签只会以文本出现；
2. 链接只认 `http/https/mailto`，`javascript:`/`data:`/相对路径降级为纯文本；
3. `a` 标签强制 `target="_blank" rel="noreferrer noopener"`（打包后 `will-navigate` 仍会拦）；
4. 代码块内容只转义、不解析行内语法；未闭合的 ``` 容错成 `pre` 到文本末尾。

## 3. 关键流程

1. **消息模型**（只加不破）：`ChatMessage` 增加 `retryable?: boolean` 与 `card?: { title, status, asOf, input?, output?, lang? }`；
   现有 `evidence` 字段保留，证据卡直接复用。
2. **渲染分支**（`App.vue` 消息循环内）：
   - `assistant` → `renderMarkdown(text).html`（`v-html`，内容已保证安全）；
   - `tool` / `system` → 卡片：标题行（名称 + 状态 + as_of）+ `<details>` 展开输入/输出（超 20000 字截断）；
   - `reasoning` → `<details>` 默认关闭，灰斜体；
   - `error` → 红字 + 「重试」按钮（重发 `lastInstruction`）。
3. **重试**：`sendInstruction` 记录 `lastInstruction`；error 时置 `retryable`；点重试调用同一函数。
4. **性能**：`messages` 超过 200 条时，旧消息折叠为「更早的 N 条」占位（不做虚拟滚动），保证 DOM 有上限。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | `renderMarkdown` + 单测（含 XSS/嵌套/未闭合） | 单测 ≥ 12 条全绿 |
| P2 | assistant 消息接入渲染；代码块/列表/引用样式 | 实拍对比 + 冒烟不回归 |
| P3 | 工具卡/证据卡/思考折叠/重试 | 冒烟新增 2 条 DOM 断言 |
| P4 | 200 条折叠与截断 | 单测（折叠计算）+ 手工压测 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 标题/列表/引用/代码/粗体渲染正确 | 单测 `markdownRender.test.ts` |
| V2 | `<img onerror>`、`<script>`、`javascript:` 不产生可执行节点 | 单测 XSS 用例 |
| V3 | 工具卡默认折叠、长输出截断 | 冒烟 DOM 断言 |
| V4 | 证据卡显示来源与 as_of、插入按钮可用 | 冒烟断言 |
| V5 | error 后「重试」能重发原指令 | 冒烟断言（用无 token 触发 error） |
| V6 | 200 条消息不卡 | 手工压测记录（写进 PR 描述） |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 自研渲染器漏 XSS | 新语法/奇怪输入 | 白名单生成 + 单测 XSS 矩阵；发现即补用例 |
| 流式半成品渲染抖动 | token 逐字到达 | 流式期间先纯文本，`done` 后再渲染 Markdown（或按 200ms 节流） |
| 消息变高导致滚动跳动 | 卡片展开 | 折叠时固定高度，展开手动滚动 |
| 回滚 | 渲染异常影响使用 | 环境变量/常量开关 `RENDER_MARKDOWN=0` 回退纯文本（保留一个版本周期） |
