# 设计方案 · fangcun-memory

> 状态：实施中 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)

## 0. 结论先行

与索引同库新增 `memories` 表；主进程 `memory.ts` 提供 propose/list/confirm/reject/forget/inject；
模型通过 `memory.propose`（low）只提议；渲染层「记忆」抽屉负责人工确认；aiBridge 每回合注入 active+normal。

## 1. 表

```sql
memories(id, kind, text, subject, predicate, object, sensitivity, confidence, source, status, created_at, updated_at)
```

## 2. 流程

1. 模型 `memory.propose` → pending；
2. 顶栏「记忆 N」红点/计数 → 抽屉确认；
3. 确认 → active；之后每回合 system 追加「【长期记忆】- …」；
4. 删除 → 行删除，立即不再注入；
5. sensitive 条目不注入（留给本地/gateway 的后续策略）。

## 3. 风险

| 风险 | 处置 |
|---|---|
| 记忆污染 | pending 必须人工确认 |
| 上下文膨胀 | 注入 ≤20 条、每条 text 截断 2000 |
| 隐私 | secret 拒绝；sensitive 不注入外网 |
