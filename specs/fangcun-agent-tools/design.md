# 设计方案 · fangcun-agent-tools

> 状态：实施中 ｜ 2026-12-10
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

**给 OpenAI 通道加 tools + 一个最多 10 轮的循环**：模型流式返回 `tool_calls` 增量 →
主进程拼接 → `runTool` 执行（只 low risk）→ 把结果作为 `role=tool` 消息回灌 → 再调模型。
工具名做 `data.quote → data_quote` 的转义映射；gateway 通道不参与。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 原生 tools 循环 | OpenAI function calling | 需要 SSE 解析 tool_calls | **选** |
| B 两段式 JSON 计划 | 先让模型输出 JSON 计划再执行 | 两次调用、易解析失败 | 备选（不支持 tools 的端点） |
| C 规则意图 | 正则识别「查行情」 | 覆盖窄、不可维护 | 不选 |

## 2. 数据与接口

```ts
// packages/scenario-core/src/openaiSse.ts 新增 delta
{ type: 'tool_call'; index: number; id?: string; name?: string; arguments?: string }

// apps/scenario-desktop/src/main/tools/openAiTools.ts
export const MODEL_TOOL_ALLOWLIST = [
  'data.quote', 'data.fundflow', 'data.announcement', 'data.dragon', 'data.research',
  'kb.search', 'file.read',
];
export function buildModelTools(): {
  tools: Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }>;
  byApiName: Map<string, { name: string; risk: string }>;
};
```

## 3. 关键流程

1. 请求带上 `tools`；模型流式返回 token / tool_call 增量。
2. 拼出 `toolCalls[]`（index → id/name/arguments 累计）。
3. 无 tool_calls → 收口返回答案。
4. 有 → 把 assistant(tool_calls) 与每个 tool 结果追加进 messages；执行时发 UI 事件；
   `runTool` 的 `data` 压成 ≤2000 字字符串（`{ok, as_of, data|error}`）。
5. 再调模型（第 2 轮…最多 10 轮工具）；第 11 次调用只允许回答。
6. 最终答案照旧落会话；工具消息不入库（P1）。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1-1 | SSE 解析 tool_calls + 单测 | 增量拼接正确 |
| P1-2 | 工具映射 + 循环 | 模型能调 `data_quote` 并拿到结果 |
| P1-3 | 失败/上限/未知工具回灌 | 不崩、不死循环 |
| P1-4 | 冒烟（真模型） | 问股价出现 tool_call(data.quote) |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | tool_call 增量能拼成完整调用 | 单测 openaiSse |
| V2 | 名字转义/还原 | 单测 openAiTools |
| V3 | 工具结果 ≤2000 字 | 单测 compact |
| V4 | 真模型问「600309 现价」触发 data.quote 并有回答 | 冒烟（模型门） |
| V5 | 工具失败不崩 | 单测/手工 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 模型不调工具 | 端点/提示词 | system prompt 明确 + 冒烟兜底 |
| 工具循环烧 token | 10 轮上限 + 结果截断 | 已有体验额度计量 |
| 工具参数乱传 | JSON 解析失败 | 回灌错误，不执行 |
| 回滚 | 出问题 | 去掉 tools 参数即回到单轮 |
