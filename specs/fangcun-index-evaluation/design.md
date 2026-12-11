# 设计方案 · fangcun-index-evaluation

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

四段管线，**只有第①段花模型钱**：

```
① 生成（抽样→出题→校验→去泄漏）→ eval-set.jsonl（带 corpus_hash）
② 判分（纯计算）→ 指标 JSON
③ 埋点（运行时，零成本）→ index_events
④ 归因（离线反事实 A/B + 漏斗）→ Index Lift
```

评测集与判分结果都落文件（`~/.fangcun/index/eval-{set,runs}.jsonl`），不进 SQLite：可 diff、可手工看一眼、不随库迁移丢。

## 1. 方案对比：谁来提供"标准答案"

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 语料自出题 + 反向校验 | 从 chunk 生成 query，再用 gold chunk 验可答性 | 有"自己考自己"风险，需去泄漏 + 抽检 | **选**（RAGAS 同思路，用户零标注） |
| B 用户标注 | 让用户标 20 条 | 用户不会标、样本有偏 | 不选（A-7 已否） |
| C 只靠在线行为 | 点击/撤销当标签 | 单人样本太少，冷启动无数据 | 仅作补充（M2） |

## 2. 数据与接口

```ts
// 评测集
interface EvalItem {
  id: string; query: string; intent: 'find_doc'|'find_fact'|'find_compare'|'find_prior';
  goldPath: string; goldChunkId: number; mustTerms: string[];
  dropped?: string;            // 丢弃原因（校验/泄漏），保留可解释
}
interface EvalSet { corpusHash: string; createdAt: string; items: EvalItem[] }

// 判分结果
interface EvalRun {
  at: string; corpusHash: string; samples: number; dropped: number;
  recall5: number; mrr: number; contextPrecision: number; citationOk: number;
  failures: Array<{ id: string; query: string; got: string[]; want: string }>;
}

// 埋点
handle('idx:event', { type: 'prefetch'|'search'|'hit_used'|'citation_check'|'citation_kept'|'user_rephrase'|'index_audit', payload })  // 批量、失败不阻断
```

`index_events` 表（schema v2）：`id, at, type, payload_json, session_id`；索引 `(type, at)`。

## 3. 关键流程

1. **生成**：`generate.ts` 抽样 → 逐条调模型（温度 0）→ 校验 → 去泄漏 → 写 `eval-set.jsonl`。
   - 成本闸门：累计 token >10 万即停，已生成部分照常落盘并标 `truncated`。
2. **判分**：`score.ts` 用 `searchIndex()` 跑每条 query → 比对 `goldPath`/`goldChunkId` → 汇总。
3. **回归**：`failures` 直接追加到评测集（标 `from: 'regression'`），下次一起跑。
4. **埋点**：主进程 `events.ts` 批量写（50 条或 2s 刷一次），任何失败只记日志不影响主流程。
5. **归因**：`ablation.ts`（离线脚本）同题跑 A（带检索）/B（不带）→ 配对 judge → `Index Lift`。
6. **体检**：设置页读最近一次 `EvalRun` + `index_audit` → 一行结论。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | `index_events` + 埋点函数 + 判分器（离线喂 gold） | 埋点落库、判分对已知 gold 给出确定值 |
| P2 | 生成器（抽样/出题/校验/去泄漏/版本化） | 语料不变重跑，结果逐字节一致 |
| P3 | 归因（A/B）+ 对账 + 体检页 | Index Lift 可出数；对账能修 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 同语料重跑判分一致 | 单测：跑两次比对 JSON |
| V2 | 去泄漏生效 | 单测：抄原文 query → 被打回 |
| V3 | 不可答 query 被丢 | 单测：桩模型回"不可答" → item.dropped |
| V4 | 成本闸门 | 单测：桩模型累计超限 → 停止且标 truncated |
| V5 | 样本不足标注 | 单测：10 条 → 报告标「样本不足」 |
| V6 | 埋点不影响主流程 | 单测：写库抛错 → 检索仍返回 |
| V7 | 对账三分类 | 单测：删/增/改各一 → 输出 1/1/1 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 自己出题自己考，分数虚高 | 指标异常高但用户仍说不好用 | 强制 10% 人工抽检校准；评测集与改写规则分离（改规则的人不看题） |
| 生成成本失控 | 语料大、模型慢 | 硬上限 + 每日 1 次 + 夜间跑 |
| 埋点写库拖慢检索 | 高频事件 | 批量 + 异步队列 + 失败丢弃 |
| 评测集与语料脱节 | 语料大改 | `corpus_hash` 变 >5% 即重建题目 |
| 归因被误读为整体涨幅 | 对外汇报 | 口径写死：只在同版本同题目对照里报（D4） |
