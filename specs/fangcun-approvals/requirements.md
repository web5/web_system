# 需求 spec · fangcun-approvals

> 状态：实施中 ｜ 2026-12-11
> 关联代码：`apps/scenario-desktop/src/main/tools/index.ts` · `aiBridge.ts` · `App.vue`
> 下游文档：[`design.md`](./design.md)

## 0. 一句话背景

工具循环目前只把 low risk 工具交给模型（行情/资金/检索/读文件）。**索引空间**（`kb.index`，medium）
需要扫盘建库，应该让模型能提，但必须由人点「允许」才执行。

## 1. 目标

| 编号 | 目标 |
|---|---|
| G1 | 模型可用 medium 工具（先 `kb.index`），但执行前必须人工审批 |
| G2 | 审批卡：工具名、risk、参数摘要、允许/拒绝 |
| G3 | 允许 → 执行并回灌模型；拒绝/超时 → 错误回灌，不执行 |
| G4 | 审计：approval.required / approval.approve / approval.reject / tool.* |

## 2. 非目标

- 不做审批中心页面（会话内卡片即可）；
- 不做「记住这个工具以后都允许」；
- high risk 工具的 UI 先用同一张卡（本期无 high 工具）。

## 3. 功能需求（FR）+ 验收判据（EARS）

| 编号 | 需求 | 验收判据（EARS） |
|---|---|---|
| FR-1 | medium 暴露 | 当模型可用工具列表构建时，系统应包含 `kb.index`（risk=medium）。 |
| FR-2 | AI 触发审批 | 当模型调用 medium 工具时，系统应返回 needsApproval 并等待人工决策，不得直接执行。 |
| FR-3 | 允许执行 | 当用户点「允许」时，系统应执行一次该工具并把结果回灌模型。 |
| FR-4 | 拒绝/超时 | 当用户拒绝或 5 分钟无决策时，系统应回灌拒绝/超时错误，不执行。 |
| FR-5 | 卡片状态 | 审批卡应显示允许/拒绝；决策后按钮失效并标注结果。 |
| FR-6 | 人类直接调用 | 当人类用 `/index` 触发时，medium 工具应直接执行（不需要模型审批）。 |

## 4. 边界

| 编号 | 边界 | 期望 |
|---|---|---|
| B1 | 重复点击允许 | 第二次无效（审批项已删除） |
| B2 | 窗口关闭 | 等待方超时，回合以错误收口 |
| B3 | 参数非法 | 审批卡显示参数摘要；执行仍走工具校验 |

## 变更日志

- 2026-12-11 建立 spec（medium 工具审批）。
- 2026-12-11 落地：
  - `runTool`：ai-agent 调 medium 时返回 needsApproval；human（`/index`）仍直接执行；
  - `waitForApproval` + `decideApproval` resolve：允许带执行结果，拒绝/超时 5 分钟回灌错误；
  - 模型工具清单加入 `kb.index`（medium）；system 提示「需用户允许」；
  - UI 审批卡：工具名/risk/参数 + 允许/拒绝，决策后标「已允许/已拒绝」；
  - 真模型 e2e：允许 → `kb.index` 成功；拒绝 → `kb.index` 失败、模型收到拒绝原因。
  - 2026-12-11 UX：审批 UI 从独立卡改为**工具卡内联**（避免「先看到失败、后看到审批」的错觉）；
    工具卡显示「需要审批（medium）」+ 允许/拒绝，决策后标「已允许/已拒绝」。
