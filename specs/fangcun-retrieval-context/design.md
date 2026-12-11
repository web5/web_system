# 设计方案 · fangcun-retrieval-context

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

**不改 FTS 内核，只加三层供给与一个决策层**：
`map.ts` 生成 L0（纯 SQL，10ms 内）→ `search.ts` 加参数并返回 `verdict/next`（纯计算）→ `aiBridge` 在组 prompt 时插 L0、在工具回灌时给 L1、在 `kb.chunk` 时给 L2。预取与引用校验都在主进程，渲染层无感。

## 1. 方案对比：结果怎么给模型

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 三层（L0/L1/L2） | 地图常驻 + 候选精简 + 按需取块 | 需要 `kb.chunk` 与位置计算 | **选** |
| B 只提上限（2000→6000） | 一行改动 | 依旧让模型在长 JSON 里自己找相关 | 不选（17 号实测问题就在"猜"） |
| C 把检索结果转自然语言 | 主进程拼一段话 | 丢 locator、不可核对 | 不选 |

## 2. 数据与接口

```ts
// indexer/map.ts
buildSpatialMap(db): { text: string; json: { dirs, recent, indexed, chunks, lastSyncAt } }  // ≤400 字

// indexer/search.ts（扩展）
interface SearchOptions {
  query: string; intent: Intent; limit?: number;
  types?: string[]; since?: string; until?: string;
  depth?: 'snippets' | 'full'; root?: string;
}
interface SearchResponse {
  hits: SearchHit[]; verdict: 'enough' | 'thin' | 'none';
  coverage: number; next?: string; candidates?: string[];   // 扩词候选
}

// tools/kb.ts
kb.map   -> { text, json }
kb.chunk -> { chunkId, path, locator, text, prev?, next? }
kb.search-> 上述 + summary 置前

// aiBridge 侧
injectL0(system, mapText)                 // 每轮
prefetchIfReferential(userText)           // 规则触发，200ms 超时放弃
verifyCitations(answerText, db)           // 回查 locator
```

## 3. 关键流程

1. 组 system：`systemBase + toolNote + 「【空间地图】\n<≤400字>」`。
2. 用户消息 → 触发词判定（指代/空间名词/工作区实体）→ 命中则预取（`kb.search` intent=find_doc）→ top3 作为一条 `system`/工具结果标注「可能相关，未使用可忽略」。
3. 模型调 `kb.search` → 返回裁决 + 候选；`thin/none` 时 `next` 里带 2 个扩词候选（来自同义词表与文件名分词）。
4. 模型调 `kb.chunk` → 单块全文。
5. 回复完成 → `verifyCitations` 扫 `#L\d+-L\d+` → 不存在则发 `citation:unverified` 事件给 UI 标记。
6. 全程写 `index_events`（见 `fangcun-index-evaluation` FR 表）。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | L0 地图 + system 注入 + 提示词三条 | 模型能回答「我空间里有什么」 |
| P2 | `intent/types/since` + `verdict/next` + `kb.chunk` | `thin` 会给扩词；`find_doc` 命中文件名 |
| P3 | 预取 + 引用校验 + 6000 上限 | 「上次那篇」不反问；坏引用被标 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | L0 ≤400 字且含索引状态 | 单测：造 200 文件 → 字数与字段断言 |
| V2 | L1 ≤1200 字、5 条 | 单测：`searchIndex` 返回 → 序列化长度 |
| V3 | `find_doc` 文件名优先 | 单测：文件名含词 vs 正文含词 → 排序 |
| V4 | `verdict` 三态 | 单测：构造 0/1/5 命中 → none/thin/enough |
| V5 | 预取只在触发词时发生 | 单测：两句样本 → 一次有/一次无 |
| V6 | 引用校验标「待核」 | 单测：编造 locator → `ok:false` |
| V7 | 预算 ≤2000 字 | 单测：极端命中 → 组装后总字节 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| L0 每轮 +400 字成本 | 长期看涨 | 硬上限 + 设置可关（`indexMapInSystem`） |
| 预取误触发 | 触发词过宽 | 白名单 + 埋点 `prefetch.unused` 观察，超 30% 收紧 |
| 裁决过于自信 | coverage 算法宽松 | 阈值可配，先按 60%；thin 一律给候选词 |
| 引用校验误报 | 行号漂移 | 用 chunk 区间包含判断，不要求精确相等 |
| 模型忽略 L1 | 上下文过长 | L1 放最后一条 user 消息之前（近因位置） |
