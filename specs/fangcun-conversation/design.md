# 设计方案 · fangcun-conversation

> 状态：实施中 ｜ 2026-12-10
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

**上下文拼装做成纯函数（可单测），会话读写放主进程，渲染层只负责「当前会话 id + 消息展示」。**
OpenAI 兼容通道直接发 `messages`（system + 历史 + user）；
gateway 通道只收 `userInput`，把 system 与历史压成文本前缀。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 渲染层拼上下文 | App.vue 传 history | 渲染层被注入后不可信；不可测 | 不选 |
| B 主进程存 + core 拼 | 纯函数 + 文件 | 需要新模块 | **选** |
| C 只存不拼 | 存会话但不带历史 | 等于没修「断片」 | 不选 |

## 2. 数据与接口

```ts
// packages/scenario-core/src/context.ts
export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface BuildMessagesInput {
  system?: string;
  history: ChatTurn[];
  user: string;
  maxTurns?: number;      // 默认 8
  maxCharsPerTurn?: number; // 默认 2000
}
export function buildChatMessages(input: BuildMessagesInput): { role: string; content: string }[];
export function composeGatewayInput(input: BuildMessagesInput): string;
```

```ts
// apps/scenario-desktop/src/main/conversations.ts
interface StoredMessage { id: string; role: 'user' | 'assistant'; content: string; createdAt: string }
interface Conversation { id: string; title: string; createdAt: string; updatedAt: string; bundleId?: string; messages: StoredMessage[] }

createConversation({ bundleId? }): Promise<Conversation>
latestConversation(): Promise<Conversation | null>
getConversation(id): Promise<Conversation | null>
appendMessage(id, msg): Promise<Conversation>
```

存储：`~/.fangcun/conversations/<id>.json`，原子写（tmp+rename），权限 600；
单会话最多 400 条（超出从最旧裁剪）；会话目录最多保留 200 个（超出的最旧删除）。

## 3. 关键流程

1. 渲染层启动 → `conversation:latest`（冒烟模式跳过）→ 恢复消息与 id；没有则等首条消息时创建。
2. 发送：`ai:run({instruction, docSnapshot, conversationId?})`。
3. 主进程：取/建会话 → 去重后追加 user → 读历史 → `buildChatMessages` → 调模型。
4. 流式：token 照旧推给渲染层；主进程累计 assistant 文本。
5. done/error：写入 assistant（非空才写）→ 更新 updatedAt/title；发 `info conversation` 事件回传 id。
6. 新对话：`conversation:new` → 清空渲染层消息 → 后续消息写入新会话。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P0-1 | `context.ts` + 单测 | 历史窗口/截断/顺序正确 |
| P0-2 | `conversations.ts` + 单测 | 创建/追加/标题/损坏跳过/上限 |
| P0-3 | aiBridge 接入 system+history+落盘 | 两轮对话第二轮带历史 |
| P0-4 | 渲染层恢复/新对话 + 冒烟 | 重启恢复；新对话清空 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | system 在 messages 首位 | 单测 context |
| V2 | 只带最近 8 轮且单条截断 | 单测 |
| V3 | 会话文件可读、标题取前 20 字 | 单测 conversations |
| V4 | 损坏文件不崩 | 单测 |
| V5 | 重启恢复最近会话 | 冒烟/手工 |
| V6 | gateway 前缀包含 system 与历史 | 单测 composeGatewayInput |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 会话文件被塞大 | 长对话 | 单会话 400 条上限 + 单条 2000 字截断 |
| 隐私 | 会话内容落盘 | 本地 600；不做云同步；设置页可清空（后续） |
| 兼容 gateway | 只收 userInput | 文本前缀；token 预算计入历史窗口 |
| 回滚 | 出问题 | 删 `conversations/` 即回到单轮，不影响产物 |
