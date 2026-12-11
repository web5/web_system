# 设计方案 · fangcun-smartness

> 状态：已评审确认 ｜ 2026-12-11
> 上游：[`requirements.md`](./requirements.md)（需求与验收判据的单一事实源，本文件不复述）

## 0. 结论先行

**纯函数算分 + 每日快照 + 三段式归因**。算分不调模型、不查网络，输入是「最近一次评测结果 + 当日埋点聚合 + 索引变更日志」，输出一屏 JSON；UI 只负责画。因为总分是加权和，**归因是精确的**（不需要 Shapley）。

## 1. 方案对比：分数怎么用

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A 5 维加权和 | 每维 0–100，权重固定 | 维度定义要准，否则"看起来有分" | **选**：可精确拆解、可版本化 |
| B 单一综合分（模型打分） | 让模型给"好用度 8/10" | 不可复现、会漂、成本 | 不选 |
| C 只展示原始指标 | 直接给 recall/延迟 | 用户看不懂 | 只作抽屉里的证据层 |

## 2. 数据与接口

```ts
// main/score/model.ts（纯函数）
interface DimInput { samples: Record<string, number | null> }   // 子指标实测值，null = 无样本
scoreDim(dim: 'index'|'evidence'|'memory'|'draft'|'stability', input: DimInput): { score: number | null; used: string[] }
scoreTotal(dims: Record<Dim, number | null>): { score: number; computed: number[]; scope: string }  // scope='4/5 维'
contribution(dimScore: number, baseline: number, weight: number): number  // 1 位小数

// main/score/snapshot.ts
buildSnapshot(date: string): ScoreSnapshot   // 读评测 + 埋点 + index_changes
saveSnapshot(s: ScoreSnapshot): void           // INSERT OR IGNORE（同日幂等）

// renderer
<SmartnessCard :snapshot="today" :baseline="baseline7d" @open="drawer = true" />
```

```json
// score_snapshots 一行
{ "date":"2026-12-11", "score_model":"v1", "score":77.2, "scope":"4/5",
  "dims":"{...}", "samples":"{...}", "baseline":"{...}", "drivers":"[...]", "caveats":"[...]" }
```

## 3. 关键流程

1. 启动 → 首屏渲染 → 异步 `snapshot:get(today)`；无则 `buildSnapshot`（≤50ms）→ `saveSnapshot`。
2. 卡片：总分 + Δ（相对 7 日中位）+ 「空间索引贡献 +5.6」；Δ<2 显示「基本持平」。
3. 抽屉：7 天折线（只连同 `score_model` 的点）+ 5 维条（今日 vs 基线）+ 索引维展开。
4. 归因：`index_changes`（建索引/迁移/规则/同义词）+ 指标变化 → 按时间窗（变化点前后 3 天）关联；有 A/B 才标「实测因果」。
5. 退步：给失败 case 两条 + 动作（跳过扫描件 / 只索引文本目录）。

## 4. 分期与任务拆解

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P1 | `model.ts` 纯函数 + 单测（三条边界：缺维度/Δ<2/基线<3 天） | 单测全绿 |
| P2 | `snapshot.ts` + 表 + 幂等 | 同日重复调用结果一致 |
| P3 | 卡片 + 抽屉 + 归因卡 | 冒烟：卡片出现、点开有三段、退步有动作 |
| P4 | `index_changes` 记录点（建索引/迁移/同义词） | 归因能关联到具体操作 |

## 5. 验证判据

| 编号 | 判据 | 验证方式 |
|---|---|---|
| V1 | 缺维度不扣分 | 单测：memory=null → 总分按 4 维、scope=4/5 |
| V2 | Δ<2 报持平 | 单测：Δ=1.4 → label='基本持平' |
| V3 | 基线<3 天不给 Δ | 单测：baseline_days=2 → Δ=null |
| V4 | 贡献之和 = Δ总分 | 单测：5 维数据 → Σcontribution ≈ Δtotal（±0.1） |
| V5 | 同日幂等 | 单测：两次 build+save → 一行 |
| V6 | 模型不可见 | 单测：组 system → 不含分数串 |
| V7 | 退步给动作 | 冒烟：构造下降快照 → 两个按钮存在 |

## 6. 风险与回滚

| 风险 | 触发条件 | 处置 |
|---|---|---|
| 维度定义被质疑 | 用户觉得「不这样算」 | 权重/地板表在 spec 与 UI 里公开；改权重走版本化 |
| 分数抖动伤信任 | 单日样本少 | 样本 <5 不进分 + Δ<2 不报 + 基线用中位数 |
| 归因误导 | 关联被读成因果 | 文案分「关联到」/「实测因果」两档（D5） |
| 与评测耦合太紧 | 评测没跑 | 索引维显示「评测中」，总分降维不崩 |
