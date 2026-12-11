# 需求 spec · fangcun-memory

> 状态：实施中 ｜ 2026-12-11
> 关联代码：`apps/scenario-desktop/src/main/{memory,tools/memoryTool}.ts` · `App.vue`
> 下游文档：[`design.md`](./design.md) · 15 号方案

## 0. 一句话背景

对话已经能记事（会话），但那是「这一篇的上下文」；长期记忆需要：
AI 提议 → 人确认 → 注入之后所有回合，并且可查看、可删除。

## 1. 已采用的决策（15 号方案）

| 编号 | 决策 | 本期落地 |
|---|---|---|
| D-M01 | 记忆库与索引同库不同表 | `memories` 表进现有 index DB |
| D-M03 | text + SPO 双存 | 列：text/subject/predicate/object |
| D-M07 | 规则+词典优先，LLM 兜底 | 本期由模型直接提议结构化条目（规则抽取后续补） |
| D-M06 | secret 永不写；sensitive 不进出外网 | secret 拒绝；注入只取 normal |

## 2. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） |
|---|---|---|
| FR-1 | 提议 | 当模型调用 `memory.propose` 时，系统应写入 `status=pending`，不得直接注入。 |
| FR-2 | 确认/忽略 | 当用户确认时置 active；忽略时置 archived；均写审计。 |
| FR-3 | 注入 | 当发起模型回合时，系统应把 active + normal 的记忆（≤20 条）追加到 system。 |
| FR-4 | 抽屉 | 顶栏「记忆 N」打开抽屉，分「待确认 / 已记住」，支持确认/忽略/删除。 |
| FR-5 | 隐私 | sensitive 不注入外部模型；secret 拒绝写入。 |
| FR-6 | 删除 | 已记住条目可删除（forget），立即不再注入。 |
| FR-7 | 查看工具 | 当用户问「你记得什么」时，模型应能调用 `memory.list` 列出已确认的 normal 记忆（sensitive 不返回）。 |

## 3. 边界

| 编号 | 边界 | 期望 |
|---|---|---|
| B1 | 空文本 | 拒绝 |
| B2 | 重复提议 | 允许（由人判断），不自动合并 |
| B3 | 记忆库很大 | 注入最多 20 条，按更新时间 |
| B4 | 会话结束 | pending 保留，重启后仍可确认 |

## 变更日志

- 2026-12-11 建立 spec 并落地 MVP（提议/确认/注入/删除）。
- 2026-12-11 补：用户问「看我的记忆」时模型说没有读取工具 → 新增 `memory.list`（low，只返回 normal）；
  提议成功后聊天区提示「到顶栏确认」；真模型 e2e 验证记忆注入（新对话直接答出偏好）。
