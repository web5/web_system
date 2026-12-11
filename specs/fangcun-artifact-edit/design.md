# 设计方案 · fangcun-artifact-edit

> 状态：实施中 ｜ 2026-12-10
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

**提议走工具、应用走人。** 模型调 `artifact_propose` 只产生 `artifact_proposal` 事件；
渲染层展示 diff 卡；用户点应用 → `artifact:apply` 在主进程校验「路径合法 + find 唯一」→
`.bak` + 原子写 → 返回新全文；撤销用内存里最近一次 before 全文。

## 1. 方案对比

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 工具提议 + 人工应用 | 模型只读，写由用户触发 | 多一个 IPC | **选** |
| B 模型直接写 | 给模型 write 工具 | 不可控、违背 D1 | 不选 |
| C 整篇重写 | 模型输出全文替换 | 丢用户修改、diff 不可读 | 不选 |
| D 多段顺序替换 | `edits[]` 在同一文本上依次匹配 | 一处失败即整体放弃 | **选**（G6） |

## 2. 数据与接口

```ts
// core
export interface ArtifactPatch { find: string; replace: string }
export function applyArtifactPatches(text: string, edits: ArtifactEdit[]): { ok: true; content: string } | { ok: false; error: string }

// main（artifactEdit.ts）
applyArtifactToFile({ path, find, replace, allowedRoots }): Promise<{ ok; content?; error? }>
undoLastApply(path): Promise<{ ok; content?; error? }>
```

- find 必须非空、长度 ≤ 4000；全文出现次数必须恰好 1。
- 写前用 `saveDraftAtomic`（自动 `.bak`），undo 同样。
- 最近一次 before 存内存 Map<path, string>，只保留一次。

## 3. 工具协议

```json
{ "name": "artifact_propose",
  "parameters": { "find": "原文精确片段", "replace": "替换后", "reason": "为什么" } }
```

- 只在 openai 通道追加（gateway 无 tools）。
- aiBridge 特判：不发 runTool，直接 emit `artifact_proposal` + 回灌 tool 消息「已展示给用户，等待确认」。
- `docPath` 由渲染层随 `ai:run` 传入（当前打开文件）。

## 4. 关键流程

1. 用户提问 → ai:run 带 docPath。
2. 模型调 `artifact_propose` → 事件带 proposal（含 docPath）。
3. UI 卡片；用户点应用 → `artifact:apply`。
4. 主进程校验 → 写 → 返回 content → 编辑器 setContent → dirty=false。
5. 撤销 → `artifact:undo` → 写回 before → 返回 content。

## 5. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P2-1 | `applyArtifactPatch` + 单测 | 唯一/0/多次/空 find 全覆盖 |
| P2-2 | `artifactEdit` + 单测 | 写后 .bak 存在，undo 还原 |
| P2-3 | 提议工具 + 事件 | 模型能触发 proposal |
| P2-4 | 卡片 + 应用/撤销 | 端到端可改可退 |

## 6. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 唯一匹配才写 | 单测 |
| V2 | 0/多次匹配拒绝 | 单测 |
| V3 | 应用后 .bak = 旧文 | 单测 |
| V4 | 撤销还原 | 单测/冒烟 |
| V5 | 提议卡片出现且能应用 | 冒烟/手工 |

## 7. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 误改 | find 过短 | 要求 ≥ 8 字且唯一；不足则拒绝 |
| 稿子变化 | 应用前用户又编辑 | find 不存在 → 拒绝提示 |
| 撤销误用 | 切文档后 | undo 只对传入 path，作用域内 |
| 回滚 | 出问题 | 不暴露提议工具即回到纯对话 |
